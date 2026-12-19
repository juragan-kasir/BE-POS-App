process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// RV5-1 (E-34): Retail's Laporan reads GET /order/get-order/:id and expects
// the ledger rows (`transactions`) so a partially refunded sale can be shown
// as collected − refunded. getOrderById never included them, so the FE fell
// back to totalPrice and overstated revenue after a partial return.

const unique = (prefix) => `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
const PRICE = 15000

let store = null
let otherStore = null
let tenant = null
let otherTenant = null
let category = null
let product = null
let adminToken = null
let otherToken = null

const auth = (token) => ({ Authorization: `Bearer ${token}` })

const sell = async (qty) => {
  const res = await request(app)
    .post('/order/create')
    .set(auth(adminToken))
    .send(
      withIdempotencyKey({
        store: store.id,
        items: [{ product: product.id, quantity: qty, productName: 'RV5-1' }],
        paymentMethod: 'cash',
        cashierName: 'RV5 Cashier'
      })
    )
  if (res.status !== 201) throw new Error('sale setup failed: ' + JSON.stringify(res.body))
  return res.body.data
}

const partialReturnAndApprove = async (order, qty) => {
  const created = await request(app)
    .post(`/pos/order/${order.id}/return`)
    .set(auth(adminToken))
    .send({
      items: [{ productId: product.id, orderItemId: order.items[0].id, qty }],
      reason: 'Rusak',
      idempotencyKey: unique('rv5ret')
    })
  if (![200, 201].includes(created.status)) {
    throw new Error('return setup failed: ' + JSON.stringify(created.body))
  }
  const retId = created.body.data.id
  const approved = await request(app)
    .patch(`/sales-return/approve/${retId}`)
    .set(auth(adminToken))
    .send({ id: retId })
  if (approved.status !== 200) throw new Error('approve failed: ' + JSON.stringify(approved.body))
  return { retId }
}

const detail = (orderId, token = adminToken) =>
  request(app)
    .get(`/order/get-order/${orderId}`)
    .set(auth(token))
    .query({ store: store.id })

beforeAll(async () => {
  tenant = await db.tenant.create({ code: unique('RV5_T'), name: unique('RV5_Tenant') })
  otherTenant = await db.tenant.create({ code: unique('RV5_OT'), name: unique('RV5_OtherTenant') })
  store = await db.location.create({ name: unique('RV5_STORE'), status: 'active', tenantId: tenant.id })
  otherStore = await db.location.create({ name: unique('RV5_OTHER'), status: 'active', tenantId: otherTenant.id })
  await db.taxConfig.create({ name: unique('RV5_PPN'), rate: 0, type: 'ppn', status: 'active', store: store.id })
  category = await db.category.create({ name: unique('RV5_CAT') })
  product = await db.product.create({
    nameProduct: unique('RV5_PROD'),
    category: category.id,
    price: PRICE,
    stock: 100
  })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 100 })

  const admin = await db.user.create({
    userName: unique('rv5_admin'),
    email: `${unique('rv5_admin')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  adminToken = await signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  const other = await db.user.create({
    userName: unique('rv5_other'),
    email: `${unique('rv5_other')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: otherStore.id,
    status: 'active'
  })
  otherToken = await signSessionToken(
    { id: other.id, userName: other.userName, roleType: 'admin', store: otherStore.id },
    JWT_SECRET
  )
  await db.cashRegister.create({
    store: store.id,
    user: admin.id,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
})

afterAll(async () => {
  const stores = [store?.id, otherStore?.id].filter(Boolean)
  const orders = (await db.order.findAll({ where: { store: stores }, paranoid: false })).map((o) => o.id)
  const returns = (await db.sales_return.findAll({ where: { store: stores }, paranoid: false })).map((r) => r.id)
  await db.accounting_outbox.destroy({ where: { store: stores }, force: true })
  await db.transaction.destroy({ where: { order: orders }, force: true })
  await db.sales_return_item.destroy({ where: { salesReturn: returns }, force: true })
  await db.sales_return.destroy({ where: { id: returns }, force: true })
  await db.order_item.destroy({ where: { order: orders }, force: true })
  await db.order_status.destroy({ where: { order: orders }, force: true })
  await db.order.destroy({ where: { id: orders }, force: true })
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.cashRegister.destroy({ where: { store: stores }, force: true })
  await db.best_selling.destroy({ where: { store: stores }, force: true })
  if (product) {
    await db.product_store_stock.destroy({ where: { product: product.id }, force: true })
    await db.product.destroy({ where: { id: product.id }, force: true })
  }
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.taxConfig.destroy({ where: { store: stores }, force: true })
  await db.user.destroy({ where: { store: stores }, force: true })
  const journalEntries = (await db.journal_entry.findAll({ where: { store: stores }, attributes: ['id'] })).map((j) => j.id)
  if (journalEntries.length) {
    await db.journal_entry_line.destroy({ where: { journalEntry: journalEntries }, force: true })
  }
  await db.journal_entry.destroy({ where: { store: stores }, force: true })
  await db.account.destroy({ where: { store: stores }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: [tenant?.id, otherTenant?.id].filter(Boolean) }, force: true })
})

describe('RV5-1 getOrderById includes the ledger rows', () => {
  test('a paid order returns exactly one transaction for the full amount', async () => {
    const order = await sell(2)
    expect(order.totalPrice).toBe(PRICE * 2)

    const res = await detail(order.id)
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.data.transactions)).toBe(true)
    expect(res.body.data.transactions).toHaveLength(1)
    expect(Number(res.body.data.transactions[0].amount)).toBe(PRICE * 2)
  })

  test('after an approved partial return the rows sum to paid minus refund', async () => {
    const order = await sell(2)
    const paid = Number(order.totalPrice)
    await partialReturnAndApprove(order, 1)
    const refund = PRICE

    const res = await detail(order.id)
    expect(res.status).toBe(200)
    const rows = res.body.data.transactions
    expect(rows).toHaveLength(2)
    // One positive collection, one negative refund row.
    expect(rows.some((row) => Number(row.amount) === paid)).toBe(true)
    expect(rows.some((row) => Number(row.amount) === -refund)).toBe(true)
    const net = rows.reduce((sum, row) => sum + Number(row.amount), 0)
    expect(net).toBe(paid - refund)
    // Ordered by id: the collection precedes its refund.
    const ids = rows.map((row) => Number(row.id))
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
  })

  test('never leaks card fields into the response', async () => {
    const order = await sell(1)
    const res = await detail(order.id)
    expect(res.status).toBe(200)
    for (const row of res.body.data.transactions) {
      expect(Object.prototype.hasOwnProperty.call(row, 'cardNumber')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(row, 'cardType')).toBe(false)
    }
  })

  test('another outlet still cannot read the order', async () => {
    const order = await sell(1)
    const res = await detail(order.id, otherToken)
    expect(res.status).not.toBe(200)
    expect([403, 404]).toContain(res.status)
  })
})
