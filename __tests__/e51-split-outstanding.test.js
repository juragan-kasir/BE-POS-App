process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// E-51 (audit 2026-12-16): open bill 16.500 → split 3 × 5.500 → pay #1 →
// cancel #3 → pay #2 leaves 5.500 outstanding. The cashier could not settle
// it: the FE only knew `totalPrice` (16.500), the BE accepts exactly the
// outstanding amount (DR-23 §M), and the split summary reported "nothing
// pending" as if the bill were paid. The BE must tell the FE what is still
// owed: `financial` on GET /order/get-order/:id and `outstanding` +
// `unallocated` in the split summary.

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const USER_ID = 7351
const OTHER_USER_ID = 7352
const TOTAL = 16500
const PART = 5500

let location = null
let otherLocation = null
let category = null
let product = null
let adminToken = null
let otherToken = null
let counter = 0

const auth = (token = adminToken) => ({ Authorization: `Bearer ${token}` })

const makeOpenBill = async () => {
  counter += 1
  const order = await db.order.create({
    orderNumber: `E51-${Date.now()}-${counter}`,
    store: location.id,
    status: 'pending',
    paymentStatus: 'unpaid',
    subTotal: TOTAL,
    totalQuantity: 3,
    totalPrice: TOTAL,
    source: 'pos'
  })
  await db.order_item.create({
    order: order.id,
    product: product.id,
    productName: product.nameProduct,
    quantity: 3,
    price: TOTAL / 3,
    totalPrice: TOTAL
  })
  return order
}

const createSplits = async (order, amounts) => {
  const res = await request(app)
    .post('/split-bill/create')
    .set(auth())
    .send({ order: order.id, items: amounts.map((amount) => ({ amount })) })
  expect(res.status).toBe(201)
  return res.body.data
}
const splitsOf = (body) => (Array.isArray(body) ? body : body.splits || body)
const paySplit = (split) =>
  request(app).put(`/split-bill/pay/${split.id}`).set(auth()).send({ paymentMethod: 'cash' })
const cancelSplit = (split) => request(app).delete(`/split-bill/cancel/${split.id}`).set(auth())
const summary = async (order, token = adminToken) =>
  request(app).get(`/split-bill/get-by-order/${order.id}`).set(auth(token)).query({ store: location.id })
const detail = (order, token = adminToken) =>
  request(app).get(`/order/get-order/${order.id}`).set(auth(token)).query({ store: location.id })

/** Split 3 × 5.500, pay #1, cancel #3, pay #2 → 11.000 collected, 5.500 owed. */
const reachE51State = async () => {
  const order = await makeOpenBill()
  const splits = splitsOf(await createSplits(order, [PART, PART, PART]))
  expect(splits).toHaveLength(3)
  expect((await paySplit(splits[0])).status).toBe(200)
  expect((await cancelSplit(splits[2])).status).toBe(200)
  expect((await paySplit(splits[1])).status).toBe(200)
  return order
}

beforeAll(async () => {
  location = await db.location.create(await withTestTenant({ name: 'E51_STORE', status: 'active' }))
  otherLocation = await db.location.create(await withTestTenant({ name: 'E51_OTHER', status: 'active' }))
  category = await db.category.create({ name: 'E51_CATEGORY' })
  product = await db.product.create({ nameProduct: 'E51_PRODUCT', category: category.id, price: PART, stock: 1000 })
  await db.product_store_stock.create({ product: product.id, store: location.id, stock: 1000 })
  for (const [id, store] of [
    [USER_ID, location.id],
    [OTHER_USER_ID, otherLocation.id]
  ]) {
    await db.user.create({
      id,
      userName: `admin_e51_${id}`,
      email: `e51-${id}@test.com`,
      roleType: 'admin',
      userType: 'admin',
      store,
      status: 'active',
      fullName: `admin_e51_${id}`
    })
  }
  adminToken = await signSessionToken(
    { id: USER_ID, userName: `admin_e51_${USER_ID}`, roleType: 'admin', store: location.id },
    JWT_SECRET
  )
  otherToken = await signSessionToken(
    { id: OTHER_USER_ID, userName: `admin_e51_${OTHER_USER_ID}`, roleType: 'admin', store: otherLocation.id },
    JWT_SECRET
  )
  await db.cashRegister.create({
    store: location.id,
    user: USER_ID,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
})

afterAll(async () => {
  // Scoped cleanup (E-50): only rows of this test's stores.
  const stores = [location?.id, otherLocation?.id].filter(Boolean)
  const orders = (await db.order.findAll({ where: { store: stores }, paranoid: false })).map((o) => o.id)
  await db.accounting_outbox.destroy({ where: { store: stores }, force: true })
  await db.split_bill.destroy({ where: { order: orders }, force: true })
  await db.transaction.destroy({ where: { order: orders }, force: true })
  await db.order_item.destroy({ where: { order: orders }, force: true })
  await db.order_status.destroy({ where: { order: orders }, force: true })
  await db.order.destroy({ where: { id: orders }, force: true })
  await db.best_selling.destroy({ where: { store: stores }, force: true })
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.cashRegister.destroy({ where: { store: stores }, force: true })
  await db.user.destroy({ where: { id: [USER_ID, OTHER_USER_ID] }, force: true })
  await db.product_store_stock.destroy({ where: { product: product?.id }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

describe('E-51 the BE tells the cashier what is still owed', () => {
  test('an unpaid open bill: outstanding = total, nothing collected', async () => {
    const order = await makeOpenBill()
    const res = await detail(order)
    expect(res.status).toBe(200)
    expect(res.body.data.financial).toMatchObject({ outstanding: TOTAL, collected: 0, netPayable: TOTAL })
  })

  test('split, pay one, cancel one, pay one: order detail says 5.500 outstanding', async () => {
    const order = await reachE51State()
    const res = await detail(order)
    expect(res.status).toBe(200)
    expect(res.body.data.paymentStatus).toBe('partially_paid')
    expect(res.body.data.financial).toMatchObject({ outstanding: PART, collected: PART * 2, netPayable: TOTAL })
  })

  test('the split summary no longer looks "all paid": outstanding and unallocated = 5.500', async () => {
    const order = await reachE51State()
    const res = await summary(order)
    expect(res.status).toBe(200)
    expect(res.body.data.summary).toMatchObject({
      totalPending: 0,
      totalPaid: PART * 2,
      outstanding: PART,
      unallocated: PART
    })
  })

  test('a pending split counts as allocated: unallocated = outstanding − pending', async () => {
    const order = await makeOpenBill()
    const splits = splitsOf(await createSplits(order, [PART, PART]))
    expect((await paySplit(splits[0])).status).toBe(200)
    const res = await summary(order)
    expect(res.body.data.summary).toMatchObject({ totalPending: PART, outstanding: TOTAL - PART, unallocated: TOTAL - PART * 2 })
  })

  test('settling with amount = outstanding (what the FE now sends) pays the order; outstanding becomes 0', async () => {
    const order = await reachE51State()
    const paid = await request(app)
      .put('/order/update-status')
      .set(auth())
      .send({ id: order.id, store: location.id, status: 'paid', paymentMethod: 'cash', amount: PART, cashAmount: PART, changeAmount: 0 })
    expect(paid.status).toBe(200)
    const res = await detail(order)
    expect(res.body.data.paymentStatus).toBe('paid')
    expect(res.body.data.financial.outstanding).toBe(0)
    const ledger = await db.transaction.sum('amount', { where: { order: order.id } })
    expect(Number(ledger)).toBe(TOTAL)
  })

  test('one new split for the remainder can be created and paid', async () => {
    const order = await reachE51State()
    const created = splitsOf(await createSplits(order, [PART]))
    expect((await paySplit(created[0])).status).toBe(200)
    const res = await detail(order)
    expect(res.body.data.paymentStatus).toBe('paid')
    expect(res.body.data.financial.outstanding).toBe(0)
  })

  test('another outlet still cannot read the order or its splits', async () => {
    const order = await makeOpenBill()
    expect([403, 404]).toContain((await detail(order, otherToken)).status)
    expect([403, 404]).toContain((await summary(order, otherToken)).status)
  })
})
