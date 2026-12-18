process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// BA-08 / VB-04: a bakery pre-order must be scheduled at least
// `leadTimeMinutes` after now. `scheduledAt < now + lead time` -> 422
// LEAD_TIME_NOT_MET with the earliest allowed time in details.

const TZ = 'Asia/Jakarta'
const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
const users = {}
const tokens = {}
const fixtures = {}
const createdUserIds = []
let storeId

const nextLocationId = async () => {
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  return Number(rows[0].id)
}

const sign = async (name, user) => {
  tokens[name] = await signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)
}

const makeUser = async (name, roleType) => {
  users[name] = await db.user.create({
    userName: `rv6_${name}_${stamp}`,
    fullName: `Lead Time ${name}`,
    email: `rv6_${name}_${stamp}@test.com`,
    roleType,
    userType: roleType === 'user' ? 'user' : 'admin',
    store: storeId,
    status: 'active'
  })
  createdUserIds.push(users[name].id)
  await sign(name, users[name])
}

const call = (name, method, path, body) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${tokens[name]}`)
  return body === undefined ? r : r.send(body)
}

let seq = 0
const key = () => `rv6-lead-${stamp}-${++seq}`

const orderBody = (scheduledAt, extra = {}) => ({
  idempotencyKey: key(),
  memberId: null,
  customerName: 'Bu Sari',
  customerPhone: '081234567890',
  fulfillmentType: 'pickup',
  scheduledAt,
  items: [{ productId: String(fixtures.product.id), qty: 1 }],
  dpAmount: 0,
  ...extra
})

const setLeadTime = (minutes) =>
  db.tenant.update(
    { bakerySettings: { businessType: 'bakery', leadTimeMinutes: minutes } },
    { where: { id: fixtures.tenant.id } }
  )

beforeAll(async () => {
  fixtures.tenant = await db.tenant.create({ code: `rv6-lead-${stamp}`, name: 'Roti Uji', businessType: 'bakery' })
  storeId = await nextLocationId()
  fixtures.store = await db.location.create({
    id: storeId,
    store: storeId,
    name: `Lead Store ${stamp}`,
    status: 'active',
    tenantId: fixtures.tenant.id,
    businessType: 'bakery',
    timezone: TZ
  })
  await makeUser('owner', 'super_admin')
  await makeUser('kasir', 'kasir')
  fixtures.category = await db.category.create({ name: `Kue ${stamp}`, tenantId: fixtures.tenant.id })
  fixtures.product = await db.product.create({
    nameProduct: `Roti ${stamp}`,
    category: fixtures.category.id,
    price: 20000,
    unit: 'pcs',
    tenantId: fixtures.tenant.id,
    status: 'active'
  })
  await db.product_store.create({ product: fixtures.product.id, store: storeId })
  await db.product_store_stock.create({ product: fixtures.product.id, store: storeId, stock: 50 })
})

afterEach(() => {
  jest.restoreAllMocks()
})

afterAll(async () => {
  const tenantId = fixtures.tenant.id
  const productIds = [fixtures.product?.id].filter(Boolean)
  const orderIds = (await db.order.findAll({ where: { store: storeId }, paranoid: false, attributes: ['id'] })).map((o) => o.id)
  const del = (model, where) => db[model].destroy({ where, force: true }).catch((e) => console.error(model, e.message))
  if (orderIds.length) {
    await del('bakery_status_history', { tenantId })
    await del('bakery_order', { tenantId })
    await db.sequelize.query('DELETE FROM accounting_outbox WHERE "referenceType" = \'order\' AND "referenceId" IN (:ids)', { replacements: { ids: orderIds } }).catch(() => {})
    await del('transaction', { order: orderIds })
    await del('order_item', { order: orderIds })
    await del('order_status', { order: orderIds })
    await del('best_selling', { productId: productIds })
    await del('order', { id: orderIds })
  } else {
    await del('bakery_status_history', { tenantId })
    await del('bakery_order', { tenantId })
  }
  await db.sequelize.query('DELETE FROM document_counter WHERE store = :store', { replacements: { store: storeId } }).catch(() => {})
  await del('product_store_stock', { product: productIds })
  await del('product_store', { product: productIds })
  await del('product', { id: productIds })
  await del('category', { tenantId })
  await del('user', { id: createdUserIds })
  await del('location', { id: storeId })
  await del('tenant', { id: tenantId })
  await db.sequelize.close()
})

describe('BA-08 bakery lead time', () => {
  test('H-0 order on a 24h lead time is refused with 422 LEAD_TIME_NOT_MET and earliest allowed time', async () => {
    await setLeadTime(24 * 60)
    const before = Date.now()
    const res = await call('kasir', 'post', `/bakery/orders?store=${storeId}`, orderBody(new Date(before + 60 * 60 * 1000).toISOString()))
    const after = Date.now()
    expect(res.status).toBe(422)
    expect(res.body.code).toBe('LEAD_TIME_NOT_MET')
    expect(res.body.details).toMatchObject({ field: 'scheduledAt', leadTimeMinutes: 24 * 60 })
    const earliest = new Date(res.body.details.earliestAllowedAt).getTime()
    expect(Number.isFinite(earliest)).toBe(true)
    expect(earliest).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000)
    expect(earliest).toBeLessThanOrEqual(after + 24 * 60 * 60 * 1000)
    expect(await db.bakery_order.count({ where: { store: storeId } })).toBe(0)
  })

  test('one millisecond before the lead time is refused; exactly at the lead time is accepted (201)', async () => {
    await setLeadTime(24 * 60)
    const now = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(now)
    const leadMs = 24 * 60 * 60 * 1000

    const tooSoon = await call('kasir', 'post', `/bakery/orders?store=${storeId}`, orderBody(new Date(now + leadMs - 1).toISOString()))
    expect(tooSoon.status).toBe(422)
    expect(tooSoon.body.code).toBe('LEAD_TIME_NOT_MET')
    expect(new Date(tooSoon.body.details.earliestAllowedAt).getTime()).toBe(now + leadMs)

    const exact = await call('kasir', 'post', `/bakery/orders?store=${storeId}`, orderBody(new Date(now + leadMs).toISOString()))
    expect(exact.status).toBe(201)
    expect(exact.body.processStatus).toBe('PENDING_CONFIRMATION')
    expect(new Date(exact.body.scheduledAt).getTime()).toBe(now + leadMs)
  })
})
