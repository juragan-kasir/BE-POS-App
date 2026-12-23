process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// FL-13: a cashier gives a manual discount above 10 % with the outlet's owner
// PIN. The owner sets the PIN; the hash never leaves the API.

const unique = (prefix) => `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
const PRICE = 50000

let store = null
let otherStore = null
let otherTenant = null
let category = null
let product = null
let adminToken = null
let cashierToken = null

const as = (token = adminToken) => ({ Authorization: `Bearer ${token}` })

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
      idempotencyKey: payload.idempotencyKey || unique('opin'),
      cashAmount: total,
      changeAmount: 0
    }))
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('OPIN_STORE'), status: 'active' }))
  otherTenant = await db.tenant.create({ code: unique('opin').toLowerCase(), name: 'OPIN Other', status: 'active' })
  otherStore = await db.location.create({ name: unique('OPIN_OTHER'), status: 'active', tenantId: otherTenant.id })
  category = await db.category.create({ name: unique('OPIN_CAT') })
  product = await db.product.create({
    nameProduct: unique('OPIN_PRODUCT'),
    category: category.id,
    price: PRICE,
    point: 1,
    stock: 1000
  })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 1000 })
  await db.taxConfig.create({ store: store.id, name: unique('OPIN_PPN'), rate: 11, type: 'ppn', status: 'active' })
  const admin = await db.user.create({
    userName: unique('opin_admin'),
    email: `${unique('opin_admin')}@test.com`,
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
    userName: unique('opin_cashier'),
    email: `${unique('opin_cashier')}@test.com`,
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
  await db.cashRegister.destroy({ where: { store: stores }, force: true })
  await db.taxConfig.destroy({ where: { store: stores }, force: true })
  await db.product_store_stock.destroy({ where: { store: stores }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.user.destroy({ where: { store: stores }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: otherTenant?.id }, force: true })
})

const PIN = '482915'
const OVER = 30000 // subtotal 100.000, cashier limit 10.000
let ownerToken = null

const setPin = (body, token = ownerToken) => request(app).put('/location/owner-pin').set(as(token)).send(body)
const pinStatus = () => request(app).get('/location/owner-pin').query({ store: store.id }).set(as(ownerToken))
const storedPin = async () => (await db.location.findByPk(store.id)).getDataValue('posSettings')

describe('owner PIN for a discount above the cashier limit', () => {
  beforeAll(async () => {
    const owner = await db.user.create({
      userName: unique('opin_owner'),
      email: `${unique('opin_owner')}@test.com`,
      roleType: 'super_admin',
      userType: 'admin',
      store: store.id,
      status: 'active'
    })
    ownerToken = await signSessionToken(
      { id: owner.id, userName: owner.userName, roleType: 'super_admin', store: store.id },
      JWT_SECRET
    )
  })

  it('without a PIN set, the cashier is told the owner has to make one', async () => {
    const res = await quote(basePayload({ manualDiscount: OVER, ownerPin: PIN }), cashierToken)
    expect(res.status).toBe(422)
    expect(res.body.code).toBe('OWNER_PIN_NOT_SET')
  })

  it('only the owner sets it, only for an own outlet, and the hash is never returned', async () => {
    expect((await setPin({ store: store.id, pin: PIN }, cashierToken)).status).toBe(403)
    expect((await setPin({ store: store.id, pin: PIN }, adminToken)).status).toBe(403)
    expect((await setPin({ store: otherStore.id, pin: PIN })).status).toBe(403)
    expect((await setPin({ store: store.id, pin: '12' })).status).toBe(400)
    expect((await pinStatus()).body.data).toEqual({ hasOwnerPin: false })

    const res = await setPin({ store: store.id, pin: PIN })
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ hasOwnerPin: true })
    expect((await pinStatus()).body.data).toEqual({ hasOwnerPin: true })
    const hash = (await storedPin()).ownerPinHash
    expect(hash).toMatch(/^\$2/)
    const seen = JSON.stringify((await db.location.findByPk(store.id)).toJSON())
    expect(seen).not.toContain('ownerPinHash')
    expect((await db.location.findByPk(otherStore.id)).getDataValue('posSettings')).toBeNull()
  })

  it('no PIN keeps the limit; a wrong PIN is refused and counted', async () => {
    const none = await quote(basePayload({ manualDiscount: OVER }), cashierToken)
    expect(none.status).toBe(403)
    expect(none.body).toMatchObject({ code: 'MANUAL_DISCOUNT_LIMIT', maxAmount: 10000 })

    const wrong = await createWithExactCash(basePayload({ manualDiscount: OVER, ownerPin: '000000' }), 77700, cashierToken)
    expect(wrong.status).toBe(403)
    expect(wrong.body).toMatchObject({ code: 'OWNER_PIN_INVALID', attemptsLeft: 4, maxAmount: 10000 })
    expect((await storedPin()).ownerPinFailures).toBe(1)
  })

  it('the right PIN is quoted and sold; the PIN is not stored and the approval is audited', async () => {
    const payload = basePayload({ manualDiscount: OVER, ownerPin: PIN })
    const priced = await quote(payload, cashierToken)
    expect(priced.status).toBe(200)
    expect(priced.body.data).toMatchObject({ discountAmount: OVER, discountSource: 'manual', totalPrice: 77700 })

    const idempotencyKey = unique('opin')
    const sold = await createWithExactCash({ ...payload, idempotencyKey }, 77700, cashierToken)
    expect(sold.status).toBe(201)
    expect(Number(sold.body.data.discountAmount)).toBe(OVER)
    expect(JSON.stringify(sold.body)).not.toContain(PIN)
    expect((await storedPin()).ownerPinFailures).toBe(0)

    let audit = null
    for (let i = 0; i < 20 && !audit; i++) {
      audit = await db.auditLog.findOne({ where: { entity: 'order', entityId: String(sold.body.data.id), action: 'approve' } })
      if (!audit) await new Promise((r) => setTimeout(r, 50))
    }
    expect(audit?.description).toContain('disetujui dengan PIN owner')
    expect(JSON.stringify(audit)).not.toContain(PIN)

    // A network retry replays the sale without asking for the PIN again.
    const retry = await createWithExactCash(basePayload({ manualDiscount: OVER, idempotencyKey }), 77700, cashierToken)
    expect(retry.body.data.id).toBe(sold.body.data.id)
  })

  it('the PIN never allows more than the purchase', async () => {
    const res = await quote(basePayload({ manualDiscount: 100001, ownerPin: PIN }), cashierToken)
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('MANUAL_DISCOUNT_LIMIT')
  })

  it('five wrong PINs lock it, even for the right one; a new PIN unlocks', async () => {
    for (let i = 0; i < 5; i++) await quote(basePayload({ manualDiscount: OVER, ownerPin: '000000' }), cashierToken)
    const locked = await quote(basePayload({ manualDiscount: OVER, ownerPin: PIN }), cashierToken)
    expect(locked.status).toBe(423)
    expect(locked.body).toMatchObject({ code: 'OWNER_PIN_LOCKED', retryAfterMin: expect.any(Number) })

    expect((await setPin({ store: store.id, pin: '7391' })).status).toBe(200)
    expect((await quote(basePayload({ manualDiscount: OVER, ownerPin: '7391' }), cashierToken)).status).toBe(200)
  })

  it('removing the PIN stops cashiers from approving', async () => {
    const res = await setPin({ store: store.id, pin: null })
    expect(res.body.data).toEqual({ hasOwnerPin: false })
    const refused = await quote(basePayload({ manualDiscount: OVER, ownerPin: '7391' }), cashierToken)
    expect(refused.body.code).toBe('OWNER_PIN_NOT_SET')
  })
})
