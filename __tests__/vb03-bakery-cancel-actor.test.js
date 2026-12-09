process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

// VB-03: cancelling a bakery pre-order records who cancelled it (DR-BKY-11).
// A customer cancellation keeps the DP (hangus); a store cancellation leaves a
// DP refund-due the POS return path later clears.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
let seq = 0
const key = () => `vb03-${stamp}-${++seq}`

let tenant, store, user, token, category, product

const call = (method, path, body) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${token}`)
  return body === undefined ? r : r.send(body)
}
const qa = () => `?store=${store.id}`

const orderBody = (dpAmount, extra = {}) => ({
  idempotencyKey: key(),
  customerName: 'Sari',
  fulfillmentType: 'pickup',
  scheduledAt: new Date(Date.now() + 2 * 86400000).toISOString(),
  items: [{ productId: String(product.id), qty: 10 }],
  dpAmount,
  ...(dpAmount > 0 ? { dpMethod: 'cash' } : {}),
  ...extra
})

beforeAll(async () => {
  tenant = await db.tenant.create({ code: `vb03-${stamp}`, name: `VB03 ${stamp}`, businessType: 'bakery' })
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  const locationId = Number(rows[0].id)
  store = await db.location.create({ id: locationId, store: locationId, name: `VB03_STORE_${stamp}`, status: 'active', tenantId: tenant.id, businessType: 'bakery', timezone: 'Asia/Jakarta' })
  user = await db.user.create({
    userName: `vb03_admin_${stamp}`,
    fullName: 'VB03 Admin',
    email: `vb03_${stamp}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken({ id: user.id, userName: user.userName, roleType: 'super_admin', store: store.id }, JWT_SECRET)
  category = await db.category.create({ name: `VB03_CAT_${stamp}`, status: 'active', tenantId: tenant.id })
  product = await db.product.create({ nameProduct: `Roti VB03 ${stamp}`, category: category.id, price: 15000, unit: 'pcs', tenantId: tenant.id, status: 'active' })
  await db.product_store.create({ product: product.id, store: store.id })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 100 })
  await db.cashRegister.create({ store: store.id, user: user.id, status: 'open', openingBalance: 0, openedAt: new Date() })
})

afterAll(async () => {
  const orderIds = (await db.order.findAll({ where: { store: store.id }, paranoid: false, attributes: ['id'] })).map((o) => o.id)
  const q = (sql, replacements) => db.sequelize.query(sql, { replacements }).catch((e) => console.error(e.message))
  const del = (model, where) => db[model].destroy({ where, force: true }).catch((e) => console.error(model, e.message))
  await del('bakery_status_history', { tenantId: tenant.id })
  await del('bakery_order', { tenantId: tenant.id })
  if (orderIds.length) {
    await q('DELETE FROM accounting_outbox WHERE "referenceType" = \'order\' AND "referenceId" IN (:ids)', { ids: orderIds })
    await del('transaction', { order: orderIds })
    await del('order_item', { order: orderIds })
    await del('order_status', { order: orderIds })
    await del('order', { id: orderIds })
  }
  await q('DELETE FROM stock_history WHERE "product" = :id', { id: product.id })
  await del('cashRegister', { store: store.id })
  await del('product_store_stock', { product: product.id })
  await del('product_store', { product: product.id })
  await del('product', { id: product.id })
  await del('category', { tenantId: tenant.id })
  await del('user', { id: user.id })
  await del('location', { id: store.id })
  await del('tenant', { id: tenant.id })
  await db.sequelize.close()
})

describe('VB-03 cancel actor (DR-BKY-11)', () => {
  test('a store cancellation records the actor and leaves the DP refund-due', async () => {
    const created = await call('post', `/bakery/orders${qa()}`, orderBody(50000))
    expect(created.status).toBe(201)
    expect(created.body.paymentStatus).toBe('partial')

    const res = await call('post', `/bakery/orders/${created.body.id}/cancel${qa()}`, { reason: 'Toko tutup mendadak', actor: 'store', idempotencyKey: key() })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ processStatus: 'CANCELLED', cancelActor: 'store', dpRefundDue: 50000, dpRefundMethod: 'cash' })
    const row = await db.bakery_order.findByPk(Number(created.body.id))
    expect(row.cancelActor).toBe('store')
    const order = await db.order.findByPk(row.orderId)
    expect(order.status).toBe('void')
  })

  test('a customer cancellation keeps the DP (no refund-due)', async () => {
    const created = await call('post', `/bakery/orders${qa()}`, orderBody(40000))
    const res = await call('post', `/bakery/orders/${created.body.id}/cancel${qa()}`, { reason: 'Pelanggan batal', actor: 'customer', idempotencyKey: key() })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ processStatus: 'CANCELLED', cancelActor: 'customer', dpRefundDue: 0, dpRefundMethod: null })
  })

  test('omitting the actor defaults to customer (backward compatible)', async () => {
    const created = await call('post', `/bakery/orders${qa()}`, orderBody(20000))
    const res = await call('post', `/bakery/orders/${created.body.id}/cancel${qa()}`, { reason: 'Batal', idempotencyKey: key() })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ cancelActor: 'customer', dpRefundDue: 0 })
  })

  test('the status endpoint carries the actor too, and an unknown actor is refused', async () => {
    const viaStatus = await call('post', `/bakery/orders${qa()}`, orderBody(30000))
    const res = await call('patch', `/bakery/orders/${viaStatus.body.id}/status${qa()}`, { status: 'CANCELLED', reason: 'Toko batal', actor: 'store', idempotencyKey: key() })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ cancelActor: 'store', dpRefundDue: 30000 })

    const bad = await call('post', `/bakery/orders${qa()}`, orderBody(0))
    const invalid = await call('post', `/bakery/orders/${bad.body.id}/cancel${qa()}`, { reason: 'Batal', actor: 'warehouse', idempotencyKey: key() })
    expect(invalid.status).toBe(400)
  })
})
