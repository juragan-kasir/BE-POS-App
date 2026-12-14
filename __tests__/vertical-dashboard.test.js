process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// GET /laundry/dashboard and GET /bakery/reports/summary: the owner/admin
// chart data. Rows are written with fixed instants so the outlet-day cut, the
// refund netting and the cancelled/outstanding rules are exact.

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const ids = { tenants: [], stores: [], users: [], orders: [], products: [], categories: [] }
const ctx = {}

const makeSide = async (vertical) => {
  const tenant = await db.tenant.create({ code: `vd-${vertical}-${RUN}-${ids.tenants.length}`, name: `VD ${vertical}`, businessType: vertical })
  ids.tenants.push(tenant.id)
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  const id = Number(rows[0].id)
  const store = await db.location.create({ id, store: id, tenantId: tenant.id, name: `VD_${id}_${RUN}`, status: 'active', businessType: vertical, timezone: 'Asia/Jakarta' })
  ids.stores.push(store.id)
  const token = {}
  for (const roleType of ['super_admin', 'admin', 'kasir']) {
    const user = await db.user.create({ userName: `vd_${roleType}_${id}_${RUN}`, email: `vd_${roleType}_${id}_${RUN}@t.test`, fullName: roleType, roleType, userType: 'admin', store: store.id, status: 'active' })
    ids.users.push(user.id)
    token[roleType] = await signSessionToken({ id: user.id, userName: user.userName, roleType, store: store.id }, JWT_SECRET)
  }
  const category = await db.category.create({ name: `VD_${id}_${RUN}`, status: 'active', tenantId: tenant.id })
  ids.categories.push(category.id)
  const product = {}
  for (const name of ['A', 'B', 'C']) {
    product[name] = (await db.product.create({ nameProduct: `${name}_${id}_${RUN}`, category: category.id, price: 1000, tenantId: tenant.id, status: 'active' })).id
    ids.products.push(product[name])
  }
  return { vertical, tenant, store, token, product }
}

let seq = 0
const addOrder = async (side, { at, total, status, paymentStatus, payments = [], qty = 1, item }) => {
  const n = ++seq
  const order = await db.order.create({
    orderNumber: `VD-${RUN}-${n}`, store: side.store.id, totalPrice: total, totalQuantity: 1, status: status === 'CANCELLED' ? 'cancelled' : 'pending',
    paymentStatus, createdAt: new Date(at), updatedAt: new Date(at)
  })
  ids.orders.push(order.id)
  const common = { tenantId: side.tenant.id, store: side.store.id, orderId: order.id, processStatus: status }
  if (side.vertical === 'laundry') await db.laundry_order.create({ ...common, receivedAt: new Date(at) })
  else await db.bakery_order.create({ ...common, fulfillmentType: 'pickup', scheduledAt: new Date(at), idempotencyKey: `vd-${RUN}-${n}`, requestHash: 'x' })
  await db.order_item.create({ order: order.id, product: side.product[item], productName: item, quantity: qty, price: total, totalPrice: total })
  for (const [amount, typePayment, when] of payments) {
    await db.transaction.create({ order: order.id, store: side.store.id, amount, typePayment, createdAt: new Date(when || at), updatedAt: new Date(when || at) })
  }
}

const seed = async (side) => {
  const [ready, done] = side.vertical === 'laundry' ? ['READY', 'PICKED_UP'] : ['READY', 'DELIVERED']
  // 2026-03-02 06:30 WIB is still 1 March in UTC: it must land on 2 March.
  await addOrder(side, { at: '2026-03-01T23:30:00Z', total: 50000, status: done, paymentStatus: 'paid', payments: [[50000, 'CASH']], item: 'A' })
  // DP on 2 March, settled by QRIS on 3 March.
  await addOrder(side, { at: '2026-03-02T05:00:00Z', total: 80000, status: ready, paymentStatus: 'paid', payments: [[30000, 'CASH'], [50000, 'QRIS', '2026-03-03T05:00:00Z']], item: 'B' })
  // DP only: 60.000 still open.
  await addOrder(side, { at: '2026-03-03T06:00:00Z', total: 100000, status: ready, paymentStatus: 'partially_paid', payments: [[40000, 'BANK_TRANSFER']], item: 'B' })
  // Paid then cancelled with a full refund the next day: not an order, nets to 0.
  await addOrder(side, { at: '2026-03-03T07:00:00Z', total: 20000, status: 'CANCELLED', paymentStatus: 'refunded', payments: [[20000, 'CASH'], [-20000, 'CASH', '2026-03-04T05:00:00Z']], item: 'C' })
  // The week before.
  await addOrder(side, { at: '2026-02-28T05:00:00Z', total: 10000, status: done, paymentStatus: 'paid', payments: [[10000, 'CASH']], item: 'A' })
}

const PATHS = { laundry: '/laundry/dashboard', bakery: '/bakery/reports/summary' }
const get = (side, role, query = {}) =>
  request(app).get(PATHS[side.vertical]).set('Authorization', `Bearer ${side.token[role]}`).query({ store: side.store.id, ...query })
const bodyOf = (side, res) => (side.vertical === 'laundry' ? res.body.data : res.body)

beforeAll(async () => {
  for (const vertical of ['laundry', 'bakery']) {
    ctx[vertical] = await makeSide(vertical)
    ctx[`${vertical}Other`] = await makeSide(vertical)
    await seed(ctx[vertical])
  }
})

afterAll(async () => {
  await db.transaction.destroy({ where: { order: ids.orders }, force: true })
  await db.order_item.destroy({ where: { order: ids.orders }, force: true })
  await db.laundry_order.destroy({ where: { orderId: ids.orders }, force: true })
  await db.bakery_order.destroy({ where: { orderId: ids.orders }, force: true })
  await db.order.destroy({ where: { id: ids.orders }, force: true })
  await db.product.destroy({ where: { id: ids.products }, force: true })
  await db.category.destroy({ where: { id: ids.categories }, force: true })
  await db.user.destroy({ where: { id: ids.users }, force: true })
  await db.location.destroy({ where: { id: ids.stores }, force: true })
  await db.tenant.destroy({ where: { id: ids.tenants }, force: true })
})

describe.each(['laundry', 'bakery'])('%s dashboard', (vertical) => {
  test('figures follow outlet days, net of refunds, without cancelled orders', async () => {
    const side = ctx[vertical]
    const res = await get(side, 'super_admin', { from: '2026-03-02', to: '2026-03-04' })
    expect(res.status).toBe(200)
    const d = bodyOf(side, res)
    expect(d.range).toEqual({ from: '2026-03-02', to: '2026-03-04', timezone: 'Asia/Jakarta' })
    expect(d.daily).toEqual([
      { date: '2026-03-02', received: 80000, orders: 2 },
      { date: '2026-03-03', received: 110000, orders: 1 },
      { date: '2026-03-04', received: -20000, orders: 0 }
    ])
    expect(d.summary).toEqual({ received: 170000, refunds: 20000, orders: 3, orderValue: 230000, avgOrder: 76667 })
    expect(d.previous).toEqual({ from: '2026-02-27', to: '2026-03-01', received: 10000, orders: 1 })
    expect(d.outstanding).toEqual({ count: 1, amount: 60000 })
    expect(d.byMethod).toEqual([
      { method: 'CASH', name: null, count: 3, amount: 80000 },
      { method: 'QRIS', name: null, count: 1, amount: 50000 },
      { method: 'BANK_TRANSFER', name: null, count: 1, amount: 40000 }
    ])
    expect(d.byMethod.reduce((s, m) => s + m.amount, 0)).toBe(d.summary.received)
    expect(d.topItems).toEqual([
      { id: String(side.product.B), name: 'B', qty: 2, amount: 180000 },
      { id: String(side.product.A), name: 'A', qty: 1, amount: 50000 }
    ])
    expect(d.byStatus.find((s) => s.status === 'CANCELLED')).toEqual({ status: 'CANCELLED', count: 1 })
    expect(d.byStatus.find((s) => s.status === 'READY')).toEqual({ status: 'READY', count: 2 })
  })

  test('admin may read it, the cashier may not', async () => {
    expect((await get(ctx[vertical], 'admin', { from: '2026-03-02', to: '2026-03-04' })).status).toBe(200)
    expect((await get(ctx[vertical], 'kasir')).status).toBe(403)
  })

  test("another tenant's outlet is refused", async () => {
    const other = ctx[`${vertical}Other`]
    const res = await request(app).get(PATHS[vertical]).set('Authorization', `Bearer ${other.token.super_admin}`).query({ store: ctx[vertical].store.id })
    expect([401, 403]).toContain(res.status)
  })

  test('an empty outlet returns zeros and one point per day', async () => {
    const other = ctx[`${vertical}Other`]
    const d = bodyOf(other, await get(other, 'super_admin'))
    expect(d.daily).toHaveLength(7)
    expect(d.summary).toEqual({ received: 0, refunds: 0, orders: 0, orderValue: 0, avgOrder: 0 })
    expect(d.byMethod).toEqual([])
    expect(d.topItems).toEqual([])
  })

  test.each([
    ['reversed', { from: '2026-03-04', to: '2026-03-02' }],
    ['too long', { from: '2026-01-01', to: '2026-12-31' }],
    ['not a date', { from: '2026-02-30', to: '2026-03-02' }],
    ['bad end-only', { to: 'kemarin' }]
  ])('a %s range is refused', async (_name, query) => {
    const res = await get(ctx[vertical], 'super_admin', query)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
  })
})
