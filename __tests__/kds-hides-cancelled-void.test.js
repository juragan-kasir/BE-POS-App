process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// G-03 (V1 gap register 2026-12-05): a cancelled or voided order never
// shows on the kitchen display, whatever its channel. Before, only QR
// orders were filtered, so a voided counter order with unserved items
// stayed on the KDS and the kitchen could cook it.

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const stamp = Date.now()

let store = null
let category = null
let product = null
let user = null
let token = null
const orders = {}

const makeOrder = async (key, { status, source }) => {
  const order = await db.order.create({
    orderNumber: `G03-${stamp}-${key}`,
    store: store.id,
    status,
    paymentStatus: status === 'pending' ? 'unpaid' : 'paid',
    source
  })
  await db.order_item.create({ order: order.id, product: product.id, quantity: 1, price: 1000, status: 'preparing' })
  orders[key] = order
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'G03_STORE', status: 'active' }))
  category = await db.category.create({ name: 'G03_CAT', status: 'active' })
  product = await db.product.create({ nameProduct: 'G03_Product', category: category.id, price: 1000 })
  user = await db.user.create({
    userName: `g03_admin_${stamp}`,
    email: `g03-${stamp}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken({ id: user.id, userName: user.userName, roleType: 'admin', store: store.id }, JWT_SECRET)

  await makeOrder('pos-paid', { status: 'paid', source: 'pos' })
  await makeOrder('pos-void', { status: 'void', source: 'pos' })
  await makeOrder('pos-cancelled', { status: 'cancelled', source: 'pos' })
  await makeOrder('null-void', { status: 'void', source: null })
  await makeOrder('qr-pending', { status: 'pending', source: 'qr' })
  await makeOrder('qr-preparing', { status: 'preparing', source: 'qr' })
  await makeOrder('qr-void', { status: 'void', source: 'qr' })
})

afterAll(async () => {
  const ids = Object.values(orders).map((o) => o.id)
  await db.order_item.destroy({ where: { order: ids }, force: true })
  await db.order.destroy({ where: { id: ids }, force: true })
  await db.user.destroy({ where: { id: user?.id }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

test('GET /order/kitchen lists live orders only', async () => {
  const res = await request(app).get('/order/kitchen').set('Authorization', `Bearer ${token}`)
  expect(res.status).toBe(200)
  const nums = (res.body.data || []).map((o) => o.orderNumber)
  expect(nums).toEqual(expect.arrayContaining([orders['pos-paid'].orderNumber, orders['qr-preparing'].orderNumber]))
  for (const key of ['pos-void', 'pos-cancelled', 'null-void', 'qr-pending', 'qr-void']) {
    expect(nums).not.toContain(orders[key].orderNumber)
  }
})
