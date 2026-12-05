process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// G-02 (V1 gap register 2026-12-05; DR-13, DR-23 §G): a sales-return
// refund with the default method goes back in the tenders that were
// actually collected, LIFO, like a void — not in the order header method,
// which for a QR order is only the diner's declared intent ("Postpaid").
// A method staff pick on purpose stays a single row in that method.

const request = require('supertest')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { planOriginalTenderRefund, isOrderHeaderMethod } = require('../api/service/returnRefundPlan')
const { normalizePaymentMethod } = require('../api/service/canonicalPayment')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

let location = null
let category = null
let product = null
let adminUser = null
let adminToken = null
let counter = 0

const sellCash = async (qty) => {
  const res = await request(app)
    .post('/order/create')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(
      withIdempotencyKey({
        store: location.id,
        items: [{ product: product.id, quantity: qty }],
        paymentMethod: 'cash',
        cashierName: 'Test Cashier'
      })
    )
  expect(res.status).toBe(201)
  return res.body.data
}

// A paid order whose header carries a QR intent ("Postpaid") but whose
// money came in as CASH then QRIS (newest).
const mixedTenderOrder = async () => {
  const order = await sellCash(10) // 100,000 + 11 % PPN = 111,000
  const total = Number(order.totalPrice)
  const cashRow = await db.transaction.findOne({ where: { order: order.id } })
  await cashRow.update({ amount: total - 50000 })
  await db.transaction.create({
    order: order.id,
    typePayment: 'QRIS',
    amount: 50000,
    referenceNumber: `QR-${Date.now()}`,
    cashRegisterId: cashRow.cashRegisterId,
    createdBy: adminUser.id
  })
  await db.order.update({ paymentMethod: 'Postpaid' }, { where: { id: order.id } })
  return { ...order, total }
}

const makeReturn = async ({ order, qty, refundAmount, refundMethod }) => {
  counter += 1
  const ret = await db.sales_return.create({
    order: order.id,
    store: location.id,
    returnNumber: `SR-G02-${Date.now()}-${counter}`,
    status: 'pending',
    reason: 'G-02 test',
    refundAmount,
    refundMethod
  })
  await db.sales_return_item.create({ salesReturn: ret.id, product: product.id, qty, unit: 'pcs' })
  return ret
}

const approve = (ret, body = {}) =>
  request(app)
    .patch(`/sales-return/approve/${ret.id}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id: ret.id, ...body })

const refundRows = (ret) =>
  db.transaction.findAll({ where: { salesReturnId: ret.id }, order: [['id', 'ASC']] })

beforeAll(async () => {
  location = await db.location.create(await withTestTenant({ name: 'G02_STORE', status: 'active' }))
  category = await db.category.create({ name: 'G02_CATEGORY' })
  product = await db.product.create({ nameProduct: 'G02_PRODUCT', category: category.id, price: 10000, stock: 500 })
  await db.product_store_stock.create({ product: product.id, store: location.id, stock: 500 })
  adminUser = await db.user.create({
    userName: 'admin_g02',
    email: 'admin_g02@test.com',
    roleType: 'admin',
    userType: 'admin',
    store: location.id,
    status: 'active'
  })
  adminToken = await signSessionToken(
    { id: adminUser.id, userName: adminUser.userName, roleType: 'admin', store: location.id },
    JWT_SECRET
  )
  await db.cashRegister.create({
    store: location.id,
    user: adminUser.id,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
  await db.taxConfig.create({ name: 'G02_PPN', rate: 11, type: 'ppn', status: 'active', store: location.id })
})

afterAll(async () => {
  const orders = await db.order.findAll({ where: { store: location?.id }, attributes: ['id'] })
  const orderIds = orders.map((o) => o.id)
  const returns = await db.sales_return.findAll({ where: { store: location?.id }, attributes: ['id'] })
  await db.sales_return_item.destroy({ where: { salesReturn: returns.map((r) => r.id) }, force: true })
  await db.transaction.destroy({ where: { order: orderIds }, force: true })
  await db.sales_return.destroy({ where: { store: location?.id }, force: true })
  await db.order_item.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: { order: orderIds }, force: true })
  await db.order.destroy({ where: { store: location?.id }, force: true })
  await db.best_selling.destroy({ where: { productId: product?.id }, force: true })
  await db.stock_history.destroy({ where: { product: product?.id }, force: true })
  await db.product_store_stock.destroy({ where: { product: product?.id }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.taxConfig.destroy({ where: { store: location?.id }, force: true })
  await db.cashRegister.destroy({ where: { store: location?.id }, force: true })
  await db.user.destroy({ where: { id: adminUser?.id }, force: true })
  await db.location.destroy({ where: { id: location?.id }, force: true })
})

describe('G-02 refund plan (pure)', () => {
  const rows = [
    { id: 1, amount: 61000, typePayment: 'CASH' },
    { id: 2, amount: 50000, typePayment: 'QRIS' }
  ]

  test('allocates newest settlement first', () => {
    const plan = planOriginalTenderRefund({ settlements: rows, alreadyRefunded: 0, amount: 60000 })
    expect(plan.ok).toBe(true)
    expect(plan.parts.map((p) => [p.row.id, p.amount])).toEqual([
      [2, 50000],
      [1, 10000]
    ])
  })

  test('continues after earlier refunds', () => {
    const plan = planOriginalTenderRefund({ settlements: rows, alreadyRefunded: 60000, amount: 20000 })
    expect(plan.parts.map((p) => [p.row.id, p.amount])).toEqual([[1, 20000]])
  })

  test('refuses more than is left on the settlements', () => {
    const plan = planOriginalTenderRefund({ settlements: rows, alreadyRefunded: 100000, amount: 20000 })
    expect(plan).toMatchObject({ ok: false, code: 'REFUND_EXCEEDS_COLLECTED' })
  })

  test('header method (as FE-POS normalises it) counts as the default', () => {
    expect(isOrderHeaderMethod('postpaid', 'Postpaid')).toBe(true)
    expect(isOrderHeaderMethod('split-bill', 'Split Bill')).toBe(true)
    expect(isOrderHeaderMethod('cash', 'Tunai')).toBe(true)
    expect(isOrderHeaderMethod(null, 'QRIS')).toBe(true)
    expect(isOrderHeaderMethod('original', 'cash')).toBe(true)
    expect(isOrderHeaderMethod('cash', 'Postpaid')).toBe(false)
  })
})

describe('PATCH /sales-return/approve — default refund follows the original tenders', () => {
  test('QR intent header: refund splits LIFO over QRIS then CASH and needs a reference for the QRIS part', async () => {
    const order = await mixedTenderOrder()
    const ret = await makeReturn({ order, qty: 5, refundAmount: 60000, refundMethod: 'postpaid' })

    const noRef = await approve(ret)
    expect(noRef.status).toBe(422)
    expect(noRef.body.code).toBe('REFERENCE_REQUIRED')
    expect(await refundRows(ret)).toHaveLength(0)

    const ok = await approve(ret, { refundReference: 'RF-G02-1' })
    expect(ok.status).toBe(200)
    const rows = await refundRows(ret)
    expect(rows.map((r) => [r.typePayment, Number(r.amount), r.referenceNumber])).toEqual([
      ['QRIS', -50000, 'RF-G02-1'],
      ['CASH', -10000, null]
    ])
    rows.forEach((r) => expect(r.cashRegisterId).not.toBeNull())

    // A second return continues on the CASH settlement; no reference needed.
    const ret2 = await makeReturn({ order, qty: 2, refundAmount: 20000, refundMethod: 'postpaid' })
    const ok2 = await approve(ret2)
    expect(ok2.status).toBe(200)
    const rows2 = await refundRows(ret2)
    expect(rows2.map((r) => [r.typePayment, Number(r.amount)])).toEqual([['CASH', -20000]])
  })

  test('a method chosen on purpose stays one row in that method', async () => {
    const order = await mixedTenderOrder()
    const ret = await makeReturn({ order, qty: 1, refundAmount: 11100, refundMethod: 'cash' })
    const ok = await approve(ret)
    expect(ok.status).toBe(200)
    const rows = await refundRows(ret)
    expect(rows.map((r) => [r.typePayment, Number(r.amount)])).toEqual([[normalizePaymentMethod('cash'), -11100]])
  })

  test('a counter cash sale refunds in cash as before', async () => {
    const order = await sellCash(2)
    const ret = await makeReturn({ order, qty: 1, refundAmount: 11100, refundMethod: 'cash' })
    const ok = await approve(ret)
    expect(ok.status).toBe(200)
    const rows = await refundRows(ret)
    expect(rows.map((r) => [r.typePayment, Number(r.amount)])).toEqual([['CASH', -11100]])
  })
})
