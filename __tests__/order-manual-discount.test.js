process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// FL-01 / FL-13: `manualDiscount` (rupiah, typed at the counter) is priced by
// the server in the quote and in the sale. A cashier may give up to 10 % of
// the subtotal; owner and admin are not limited.

const unique = (prefix) => `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
const PRICE = 50000
const TIER_PERCENT = 10
const DISCOUNT_NOMINAL = 5000

let store = null
let otherStore = null
let category = null
let product = null
let tier = null
let voucher = null
let adminToken = null
let cashierToken = null
const memberIds = []

const as = (token = adminToken) => ({ Authorization: `Bearer ${token}` })

async function makeMember({ storeId = store.id, tierId = null, totalPoints = 0 } = {}) {
  const m = await db.member.create({
    name: unique('MANUAL_MEMBER'),
    phoneNumber: `08${Math.floor(1e9 + Math.random() * 9e9)}`,
    store: storeId,
    tier: tierId,
    totalPoints,
    lifetimePoints: totalPoints,
    status: 'active'
  })
  memberIds.push(m.id)
  return m
}

const basePayload = (extra = {}) => ({
  store: store.id,
  items: [{ product: product.id, quantity: 2 }],
  ...extra
})

const quote = (payload, token) => request(app).post('/order/quote').set(as(token)).send(payload)

async function createWithExactCash(payload, total, token) {
  return request(app)
    .post('/order/create')
    .set(as(token))
    .send(withIdempotencyKey({
      ...payload,
      paymentMethod: 'cash',
      cashierName: 'Manual Cashier',
      idempotencyKey: payload.idempotencyKey || unique('manual'),
      cashAmount: total,
      changeAmount: 0
    }))
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('MANUAL_STORE'), status: 'active' }))
  otherStore = await db.location.create(await withTestTenant({ name: unique('MANUAL_OTHER'), status: 'active' }))
  category = await db.category.create({ name: unique('MANUAL_CAT') })
  product = await db.product.create({
    nameProduct: unique('MANUAL_PRODUCT'),
    category: category.id,
    price: PRICE,
    point: 1,
    stock: 1000
  })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 1000 })
  await db.taxConfig.create({ store: store.id, name: unique('MANUAL_PPN'), rate: 11, type: 'ppn', status: 'active' })
  tier = await db.member_tier.create({
    store: store.id,
    name: unique('MANUAL_TIER'),
    minPoints: 0,
    maxPoints: 1000000,
    discountPercent: TIER_PERCENT,
    status: 'active'
  })
  voucher = await db.discount.create({
    store: store.id,
    name: unique('MANUAL_DISC'),
    type: 'nominal',
    value: DISCOUNT_NOMINAL,
    status: 'active'
  })
  const admin = await db.user.create({
    userName: unique('manual_admin'),
    email: `${unique('manual_admin')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  adminToken = await signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  const cashier = await db.user.create({
    userName: unique('manual_cashier'),
    email: `${unique('manual_cashier')}@test.com`,
    roleType: 'kasir',
    userType: 'user',
    store: store.id,
    status: 'active'
  })
  cashierToken = await signSessionToken(
    { id: cashier.id, userName: cashier.userName, roleType: 'kasir', store: store.id },
    JWT_SECRET
  )
  const openRes = await request(app)
    .post('/cash-register/open')
    .set(as())
    .send({ store: store.id, openingBalance: 100000, shift: 1 })
  if (![200, 201].includes(openRes.status)) {
    throw new Error('register setup failed: ' + JSON.stringify(openRes.body))
  }
})

afterAll(async () => {
  const stores = [store?.id, otherStore?.id].filter(Boolean)
  const orderIds = (await db.order.findAll({ where: { store: stores }, attributes: ['id'] })).map((o) => o.id)
  await db.transaction.destroy({ where: { order: orderIds }, force: true })
  await db.order_item.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: { order: orderIds }, force: true })
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.order.destroy({ where: { id: orderIds }, force: true })
  await db.member_point_history.destroy({ where: { member: memberIds }, force: true })
  await db.member.destroy({ where: { id: memberIds }, force: true })
  await db.member_tier.destroy({ where: { store: stores }, force: true })
  await db.discount.destroy({ where: { store: stores }, force: true })
  await db.cashRegister.destroy({ where: { store: stores }, force: true })
  await db.taxConfig.destroy({ where: { store: stores }, force: true })
  await db.product_store_stock.destroy({ where: { store: stores }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.user.destroy({ where: { store: stores }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

// Two items of 50.000: subtotal 100.000, PPN 11 %.
describe('manual discount at the counter', () => {
  test('the quote and the sale charge the discounted total', async () => {
    const payload = basePayload({ manualDiscount: 10000 })
    const q = await quote(payload, cashierToken)
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({
      discountSource: 'manual',
      discountAmount: 10000,
      taxAmount: 9900,
      totalPrice: 99900
    })

    const c = await createWithExactCash({ ...payload, expectedTotal: 99900 }, 99900, cashierToken)
    expect(c.status).toBe(201)
    expect(Number(c.body.data.totalPrice)).toBe(99900)
    expect(Number(c.body.data.discountAmount)).toBe(10000)
    expect(c.body.data.discountType).toBe('nominal')
  })

  test('a cashier above 10 % is refused and nothing is sold; the owner side is not limited', async () => {
    const payload = basePayload({ manualDiscount: 10001 })
    const before = await db.order.count({ where: { store: store.id } })
    for (const res of [
      await quote(payload, cashierToken),
      await createWithExactCash(payload, 99899, cashierToken)
    ]) {
      expect(res.status).toBe(403)
      expect(res.body).toMatchObject({ code: 'MANUAL_DISCOUNT_LIMIT', maxAmount: 10000, maxPercent: 10 })
    }
    expect(await db.order.count({ where: { store: store.id } })).toBe(before)

    const q = await quote(basePayload({ manualDiscount: 50000 }))
    expect(q.status).toBe(200)
    expect(q.body.data.discountAmount).toBe(50000)
  })

  test('nobody can discount more than the subtotal, or send a malformed amount', async () => {
    const over = await quote(basePayload({ manualDiscount: 100001 }))
    expect(over.status).toBe(422)
    expect(over.body.code).toBe('MANUAL_DISCOUNT_EXCEEDS_SUBTOTAL')
    for (const manualDiscount of [-1, 1.5, 'abc']) {
      expect((await quote(basePayload({ manualDiscount }))).status).toBe(400)
    }
  })

  test('it replaces the member tier and a voucher, never stacks', async () => {
    const m = await makeMember({ tierId: tier.id })
    const q = await quote(
      basePayload({ customerId: m.id, discountId: voucher.id, manualDiscount: 2000 })
    )
    expect(q.status).toBe(200)
    expect(q.body.data).toMatchObject({ discountSource: 'manual', discountAmount: 2000 })
  })

  test('the legacy discountValue field is still ignored', async () => {
    const q = await quote(basePayload({ discountType: 'nominal', discountValue: 5000 }))
    expect(q.body.data).toMatchObject({ discountSource: 'none', discountAmount: 0 })
  })

  test('a retry replays; the same key with another discount is refused', async () => {
    const payload = basePayload({ manualDiscount: 10000, idempotencyKey: unique('manual_replay') })
    const first = await createWithExactCash(payload, 99900)
    expect(first.status).toBe(201)
    const again = await createWithExactCash(payload, 99900)
    expect(again.status).toBe(200)
    expect(again.body.data.id).toBe(first.body.data.id)
    const other = await createWithExactCash({ ...payload, manualDiscount: 0 }, 99900)
    expect(other.status).toBe(409)
    expect(other.body.code).toBe('IDEMPOTENCY_MISMATCH')
  })
})
