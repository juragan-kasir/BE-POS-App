process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'
// Vercel runs in UTC; a developer machine in WIB would hide the shift.
process.env.TZ = 'UTC'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')

// A warung shops at the market and sells its first bowl before 07:00 WIB,
// which is still the day before in UTC. Both belong to today.

const stamp = Date.now()
const USER_ID = 8651
let store
let order
let expense
let token
let supplier

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `DAYS_${stamp}`, status: 'active' }))
  const early = new Date('2026-12-26T22:43:00.000Z') // 27 Dec 05:43 WIB
  order = await db.order.create({
    orderNumber: `DAYS-${stamp}`,
    store: store.id,
    status: 'paid',
    paymentStatus: 'paid',
    subTotal: 50000,
    totalPrice: 50000,
    totalQuantity: 1,
    createdAt: early
  })
  await db.transaction.create({ order: order.id, typePayment: 'CASH', amount: 50000 })
  expense = await db.expense.create({
    store: store.id,
    expenseNumber: `DAYS-${stamp}`,
    description: `DAYS-${stamp}`,
    amount: 10000,
    status: 'approved',
    date: early
  })
  await db.user.create({
    id: USER_ID,
    userName: `days_${stamp}`,
    email: `days-${stamp}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  token = await signSessionToken(
    { id: USER_ID, userName: `days_${stamp}`, roleType: 'super_admin' },
    process.env.JWT_SECRET_KEY || 'secret-key-user'
  )
})

afterAll(async () => {
  await db.transaction.destroy({ where: { order: order?.id }, force: true })
  await db.expense.destroy({ where: { id: expense?.id }, force: true })
  await db.order.destroy({ where: { id: order?.id }, force: true })
  await db.accounting_outbox.destroy({ where: { store: store.id }, force: true })
  await db.purchase_payment.destroy({ where: { store: store.id }, force: true })
  await db.purchase_order.destroy({ where: { store: store.id }, force: true })
  if (supplier) await db.supplier.destroy({ where: { id: supplier.id }, force: true })
  await db.journal_entry_line.destroy({ where: {}, force: true })
  await db.journal_entry.destroy({ where: { store: store.id }, force: true })
  await db.account.destroy({ where: { store: store.id }, force: true })
  await db.user.destroy({ where: { id: USER_ID }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

const dashboard = (query) =>
  request(app)
    .get('/pos/dashboard/super-admin')
    .query({ store: store.id, ...query })
    .set('Authorization', `Bearer ${token}`)

test('one day: the early sale, its payment and the expense are on that store day', async () => {
  const res = await dashboard({ startDate: '2026-12-27', endDate: '2026-12-27' })
  expect(res.status).toBe(200)
  expect(res.body.data.kpiTrend).toEqual([
    expect.objectContaining({
      date: '2026-12-27',
      revenue: 50000,
      orders: 1,
      expense: 10000,
      inflow: 50000,
      outflow: 10000
    })
  ])
  expect(res.body.data.storePerformance[0].net).toBe(40000)
})

test('the day before is empty', async () => {
  const res = await dashboard({ startDate: '2026-12-26', endDate: '2026-12-26' })
  expect(res.status).toBe(200)
  expect(res.body.data.kpiTrend).toEqual([])
  expect(res.body.data.summary.revenue).toBe(0)
})

test('market shopping paid at 05:30 WIB is dated today, not yesterday', async () => {
  supplier = await db.supplier.create({ name: `DAYS_SUP_${stamp}` })
  const po = await db.purchase_order.create({
    orderNumber: `DAYS-PO-${stamp}`,
    store: store.id,
    status: 'ordered',
    totalAmount: 20000,
    finalAmount: 20000
  })
  const res = await request(app)
    .post('/purchase-payment/create')
    .set('Authorization', `Bearer ${token}`)
    .send({
      store: store.id,
      purchaseOrder: po.id,
      supplier: supplier.id,
      amount: 20000,
      paymentMethod: 'cash',
      paymentDate: '2026-12-26T22:30:00.000Z'
    })
  expect(res.status).toBe(201)
  const saved = await db.purchase_payment.findOne({ where: { purchaseOrder: po.id } })
  expect(saved.paymentDate).toBe('2026-12-27')
})
