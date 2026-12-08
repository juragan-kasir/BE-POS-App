process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// G-10 (gap register 2026-12-05, MC-1): the split status enum gains the
// terminal labels CANCELLED / SUPERSEDED / VOIDED, retired splits keep a
// durable status instead of a soft delete, and the final split payment no
// longer flips the order's fulfilment status to 'paid' (DR-23 §C: payment and
// fulfilment are separate; BA §35.10 E).

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const qrOrderExpiry = require('../api/service/qrOrderExpiry')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const USER_ID = 7310

let location = null
let category = null
let product = null
let adminToken = null
let orderCounter = 0

const makeOrder = async ({
  qty = 5,
  totalPrice = 50000,
  paymentStatus = 'unpaid',
  status = 'pending',
  source = 'qr',
  createdBy = null
} = {}) => {
  orderCounter += 1
  const order = await db.order.create({
    orderNumber: `G10-SPL-${Date.now()}-${orderCounter}`,
    store: location.id,
    status,
    paymentStatus,
    subTotal: totalPrice,
    totalQuantity: qty,
    totalPrice,
    source,
    createdBy
  })
  await db.order_item.create({
    order: order.id,
    product: product.id,
    productName: product.nameProduct,
    quantity: qty,
    price: totalPrice / qty,
    totalPrice
  })
  return order
}

const createSplits = async (order, amounts) => {
  const res = await request(app)
    .post('/split-bill/create')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ order: order.id, items: amounts.map((amount) => ({ amount })) })
  expect(res.status).toBe(201)
  return res.body.data
}

const paySplit = (split) =>
  request(app)
    .put(`/split-bill/pay/${split.id}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ paymentMethod: 'cash' })

const updateStatus = (order, body) =>
  request(app)
    .put('/order/update-status')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id: order.id, store: location.id, ...body })

beforeAll(async () => {
  process.env.QR_PENDING_EXPIRY_MINUTES = '30'
  location = await db.location.create(await withTestTenant({ name: 'G10_SPL_STORE', status: 'active' }))
  category = await db.category.create({ name: 'G10_SPL_CATEGORY' })
  product = await db.product.create({
    nameProduct: 'G10_SPL_PRODUCT',
    category: category.id,
    price: 10000,
    stock: 1000
  })
  await db.product_store_stock.create({
    product: product.id,
    store: location.id,
    stock: product.stock
  })
  await db.user.create({
    id: USER_ID,
    userName: 'admin_g10_spl',
    email: 'p14-7310-g10-split@test.com',
    roleType: 'admin',
    userType: 'admin',
    store: location.id,
    status: 'active',
    fullName: 'admin_g10_spl'
  })
  adminToken = await signSessionToken(
    { id: USER_ID, userName: 'admin_g10_spl', roleType: 'admin', store: location.id },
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
  delete process.env.QR_PENDING_EXPIRY_MINUTES
  await db.cashRegister.destroy({ where: { store: location.id }, force: true })
  await db.user.destroy({ where: { id: [USER_ID] }, force: true })
  await db.split_bill.destroy({ where: {}, force: true })
  await db.order_item.destroy({ where: {}, force: true })
  await db.transaction.destroy({ where: {}, force: true })
  await db.order_status.destroy({ where: {}, force: true })
  await db.order.destroy({ where: { store: location.id }, force: true })
  await db.best_selling.destroy({ where: { productId: product?.id }, force: true })
  await db.stock_history.destroy({ where: { product: product?.id }, force: true })
  await db.product_store_stock.destroy({ where: { product: product?.id }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.location.destroy({ where: { id: location?.id }, force: true })
})

describe('G-10 split status enum + fulfilment separation', () => {
  test('the final split payment settles the ledger but leaves fulfilment untouched', async () => {
    const order = await makeOrder({ qty: 5, totalPrice: 50000 })
    const [splitA, splitB] = await createSplits(order, [25000, 25000])

    expect((await paySplit(splitA)).status).toBe(200)
    const payB = await paySplit(splitB)
    expect(payB.status).toBe(200)
    expect(payB.body.data.orderComplete).toBe(true)

    const finalOrder = await db.order.findByPk(order.id)
    expect(finalOrder.paymentStatus).toBe('paid')
    // DR-23 §C: 'paid' is not a fulfilment status — the split payment must
    // not move the order through the fulfilment lifecycle.
    expect(finalOrder.status).toBe('pending')

    const splits = await db.split_bill.findAll({ where: { order: order.id } })
    expect(splits.map((s) => s.status)).toEqual(['paid', 'paid'])

    const ledger = await db.transaction.findAll({ where: { order: order.id } })
    expect(ledger.reduce((sum, t) => sum + Number(t.amount), 0)).toBe(50000)
  })

  test('cancelling a pending split persists a durable CANCELLED status, not a soft delete', async () => {
    const order = await makeOrder({ qty: 5, totalPrice: 50000 })
    const [splitA, splitB] = await createSplits(order, [20000, 30000])

    const cancel = await request(app)
      .delete(`/split-bill/cancel/${splitA.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(cancel.status).toBe(200)

    const row = await db.split_bill.findByPk(splitA.id, { paranoid: false })
    expect(row).not.toBeNull()
    expect(row.status).toBe('cancelled')
    expect(row.deletedAt).toBeNull()

    // Idempotent surface: a second cancel no longer behaves like a 404; the
    // split is there, it is simply no longer pending.
    const again = await request(app)
      .delete(`/split-bill/cancel/${splitA.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(again.status).toBe(409)

    // The FE contract is unchanged: retired splits are not exposed as live
    // collection plans.
    const list = await request(app)
      .get(`/split-bill/get-by-order/${order.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect([list.status]).toEqual([200])
    expect(list.body.data.splits).toHaveLength(1)
    expect(list.body.data.splits[0].id).toBe(splitB.id)
    expect(list.body.data.summary.totalSplits).toBe(1)
    expect(list.body.data.summary.totalPending).toBe(30000)
  })

  test('a full settlement supersedes every remaining pending split durably', async () => {
    const order = await makeOrder({ qty: 5, totalPrice: 50000 })
    await createSplits(order, [20000, 30000])

    const settle = await updateStatus(order, { status: 'paid', paymentMethod: 'cash' })
    expect(settle.status).toBe(200)

    const rows = await db.split_bill.findAll({ where: { order: order.id }, paranoid: false })
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.status).toBe('superseded')
      expect(row.deletedAt).toBeNull()
    }
  })

  test('cancelling an order retires its pending splits as CANCELLED durably', async () => {
    const order = await makeOrder({ qty: 5, totalPrice: 50000 })
    await createSplits(order, [20000, 30000])

    const cancel = await updateStatus(order, { status: 'cancelled', reason: 'Customer left' })
    expect(cancel.status).toBe(200)

    const rows = await db.split_bill.findAll({ where: { order: order.id }, paranoid: false })
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.status).toBe('cancelled')
      expect(row.deletedAt).toBeNull()
    }
  })

  test('voiding a partially paid order voids the pending split and keeps the paid one', async () => {
    const order = await makeOrder({ qty: 5, totalPrice: 50000 })
    const [splitA, splitB] = await createSplits(order, [20000, 30000])

    const payA = await paySplit(splitA)
    expect(payA.status).toBe(200)
    expect(payA.body.data.orderComplete).toBe(false)

    const voidRes = await updateStatus(order, { status: 'void', reason: 'Void after partial collection' })
    expect(voidRes.status).toBe(200)

    const paid = await db.split_bill.findByPk(splitA.id, { paranoid: false })
    expect(paid.status).toBe('paid')
    expect(paid.deletedAt).toBeNull()

    const pending = await db.split_bill.findByPk(splitB.id, { paranoid: false })
    expect(pending.status).toBe('voided')
    expect(pending.deletedAt).toBeNull()
  })

  test('a split cancelled durably no longer blocks QR pending expiry', async () => {
    const order = await makeOrder({ qty: 1, totalPrice: 10000 })
    const [split] = await createSplits(order, [10000])

    const cancel = await request(app)
      .delete(`/split-bill/cancel/${split.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(cancel.status).toBe(200)

    // The retired row still exists, so the expiry guard must judge it by
    // status, not by row presence.
    expect(await db.split_bill.count({ where: { order: order.id } })).toBe(1)

    const now = new Date(new Date(order.createdAt).getTime() + 60 * 60 * 1000)
    const expired = await qrOrderExpiry.expireStaleQrOrders({ now, store: location.id })
    expect(expired.map((e) => e.id)).toContain(order.id)
  })
})
