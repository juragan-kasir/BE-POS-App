process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// The register detail shows, per cash sale, what the customer handed over
// and the change they got, and the totals of the shift.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const SUFFIX = Date.now()

let store
let user
let token
let register
const orders = {}

const sale = async (name, total, rows) => {
  const order = await db.order.create({
    orderNumber: `RCT-${name}-${SUFFIX}`,
    store: store.id,
    createdBy: user.id,
    status: 'paid',
    paymentStatus: 'paid',
    source: 'pos',
    totalPrice: total
  })
  for (const row of rows) {
    await db.transaction.create({ order: order.id, cashRegisterId: register.id, ...row })
  }
  orders[name] = order.id
}

const get = (path, query = {}) =>
  request(app)
    .get(path)
    .query({ store: store.id, ...query })
    .set('Authorization', `Bearer ${token}`)

const TENDER = { received: 90000, change: 15000, changeCount: 2, exactCount: 1, refunds: 5000, net: 70000 }

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `RCT_${SUFFIX}` }))
  user = await db.user.create({
    userName: `rct_${SUFFIX}`,
    roleType: 'admin',
    store: store.id,
    password: 'x'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  register = await db.cashRegister.create({
    store: store.id,
    user: user.id,
    openingBalance: 100000,
    status: 'open',
    openedAt: new Date(Date.now() - 3600000)
  })
  await sale('CHANGE', 45000, [
    { typePayment: 'CASH', amount: 45000, cashReceived: 50000, changeGiven: 5000 },
    { typePayment: 'CASH', amount: -5000 }
  ])
  // No tender recorded: the amount itself, exact money.
  await sale('EXACT', 15000, [{ typePayment: 'CASH', amount: 15000 }])
  await sale('WALLET', 15000, [{ typePayment: 'E_WALLET', amount: 15000 }])
  await sale('SPLIT', 30000, [
    { typePayment: 'CASH', amount: 15000, cashReceived: 25000, changeGiven: 10000 },
    { typePayment: 'QRIS', amount: 15000 }
  ])
})

afterAll(async () => {
  const ids = Object.values(orders)
  await db.transaction.destroy({ where: { order: ids }, force: true })
  await db.order.destroy({ where: { id: ids }, force: true })
  await db.cashRegister.destroy({ where: { id: register.id }, force: true })
  await db.user.destroy({ where: { id: user.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

test('each order in the register list carries its cash and its change', async () => {
  const res = await get('/order/get-orders', { cashRegisterId: register.id })
  expect(res.status).toBe(200)
  const tender = Object.fromEntries(res.body.data.map((order) => [order.id, order.cashTender]))
  expect(tender[orders.CHANGE]).toEqual({ received: 50000, change: 5000 })
  expect(tender[orders.EXACT]).toEqual({ received: 15000, change: 0 })
  expect(tender[orders.WALLET]).toBeNull()
  expect(tender[orders.SPLIT]).toEqual({ received: 25000, change: 10000 })
  expect(res.body.pagination.total).toBe(4)
  const split = res.body.data.find((order) => order.id === orders.SPLIT)
  expect(split.paymentMethod).toBeNull()
  expect(split.paymentMethods).toEqual(['CASH', 'QRIS'])
})

test('the open register totals them, and they lead to the drawer cash', async () => {
  const { data } = (await get('/cash-register/current')).body
  expect(data.cashTender).toEqual(TENDER)
  expect(data.expectedCash).toBe(100000 + TENDER.net)
})

test('the register detail shows the same totals, also once it is closed', async () => {
  const open = await get(`/cash-register/z-report/${register.id}`)
  expect(open.body.data.reconciliation.cashTender).toEqual(TENDER)

  const closed = await request(app)
    .put(`/cash-register/close/${register.id}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ storeId: store.id, store: store.id, closingBalance: 170000 })
  expect(closed.status).toBe(200)
  const after = await get(`/cash-register/z-report/${register.id}`)
  expect(after.body.data.reconciliation.cashTender).toEqual(TENDER)
})
