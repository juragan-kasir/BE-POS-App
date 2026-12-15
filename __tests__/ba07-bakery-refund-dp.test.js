process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

// BA-07 (audit 2026-12-15, DR-BKY-11): when the store cancels, the DP goes
// back to the customer. The POS return path refuses a DP-only order (409), so
// POST /bakery/orders/:id/refund-dp books the refund on the ledger.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
let seq = 0
const key = () => `ba07-${stamp}-${++seq}`

let tenant, store, user, token, kasirToken, kasir, category, product

const call = (method, path, body, as = token) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${as}`)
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
  tenant = await db.tenant.create({ code: `ba07-${stamp}`, name: `BA07 ${stamp}`, businessType: 'bakery' })
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  const locationId = Number(rows[0].id)
  store = await db.location.create({ id: locationId, store: locationId, name: `BA07_STORE_${stamp}`, status: 'active', tenantId: tenant.id, businessType: 'bakery', timezone: 'Asia/Jakarta' })
  user = await db.user.create({
    userName: `ba07_admin_${stamp}`,
    fullName: 'BA07 Admin',
    email: `ba07_${stamp}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken({ id: user.id, userName: user.userName, roleType: 'super_admin', store: store.id }, JWT_SECRET)
  kasir = await db.user.create({ userName: `ba07_kasir_${stamp}`, fullName: 'BA07 Kasir', email: `ba07k_${stamp}@test.com`, roleType: 'kasir', userType: 'user', store: store.id, status: 'active' })
  kasirToken = await signSessionToken({ id: kasir.id, userName: kasir.userName, roleType: 'kasir', store: store.id }, JWT_SECRET)
  category = await db.category.create({ name: `BA07_CAT_${stamp}`, status: 'active', tenantId: tenant.id })
  product = await db.product.create({ nameProduct: `Roti BA07 ${stamp}`, category: category.id, price: 15000, unit: 'pcs', tenantId: tenant.id, status: 'active' })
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
  await del('user', { id: [user.id, kasir.id] })
  await del('location', { id: store.id })
  await del('tenant', { id: tenant.id })
  await db.sequelize.close()
})

const ledger = async (bakeryOrderId) => {
  const row = await db.bakery_order.findByPk(Number(bakeryOrderId))
  return db.transaction.findAll({ where: { order: row.orderId }, order: [['id', 'ASC']] })
}
const storeCancelled = async (dpAmount, extra) => {
  const created = await call('post', `/bakery/orders${qa()}`, orderBody(dpAmount, extra))
  expect(created.status).toBe(201)
  const res = await call('post', `/bakery/orders/${created.body.id}/cancel${qa()}`, { reason: 'Oven rusak', actor: 'store', idempotencyKey: key() })
  expect(res.body.dpRefundDue).toBe(dpAmount)
  return created.body.id
}

describe('BA-07 refund DP after a store cancellation', () => {
  test('cash DP: refund booked on the open register, DP nets to 0, replay is a no-op', async () => {
    const id = await storeCancelled(50000)
    const k = key()
    const res = await call('post', `/bakery/orders/${id}/refund-dp${qa()}`, { idempotencyKey: k })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ dpRefundDue: 0, paymentStatus: 'refunded' })
    const rows = await ledger(id)
    expect(rows.reduce((s, r) => s + Number(r.amount), 0)).toBe(0)
    const refund = rows.find((r) => Number(r.amount) < 0)
    expect(refund.typePayment).toBe('CASH')
    expect(refund.cashRegisterId).toBeTruthy()

    const replay = await call('post', `/bakery/orders/${id}/refund-dp${qa()}`, { idempotencyKey: k })
    expect(replay.status).toBe(200)
    expect((await ledger(id)).filter((r) => Number(r.amount) < 0)).toHaveLength(1)

    const twice = await call('post', `/bakery/orders/${id}/refund-dp${qa()}`, { idempotencyKey: key() })
    expect(twice.status).toBe(409)
    expect(twice.body.code || twice.body.error?.code).toBe('DP_REFUND_NOT_DUE')
  })

  test('QRIS DP: refund defaults to QRIS and needs its reference', async () => {
    const id = await storeCancelled(30000, { dpMethod: 'qris', dpNote: `QR-DP-${stamp}` })
    const noRef = await call('post', `/bakery/orders/${id}/refund-dp${qa()}`, { idempotencyKey: key() })
    expect(noRef.status).toBe(422)
    expect(noRef.body.code || noRef.body.error?.code).toBe('REFERENCE_REQUIRED')
    const ok = await call('post', `/bakery/orders/${id}/refund-dp${qa()}`, { referenceNumber: `QR-RF-${stamp}`, idempotencyKey: key() })
    expect(ok.status).toBe(200)
    const refund = (await ledger(id)).find((r) => Number(r.amount) < 0)
    expect(refund).toMatchObject({ typePayment: 'QRIS', referenceNumber: `QR-RF-${stamp}` })
  })

  test('a customer cancellation keeps the DP: nothing to refund', async () => {
    const created = await call('post', `/bakery/orders${qa()}`, orderBody(20000))
    await call('post', `/bakery/orders/${created.body.id}/cancel${qa()}`, { reason: 'Pelanggan batal', actor: 'customer', idempotencyKey: key() })
    const res = await call('post', `/bakery/orders/${created.body.id}/refund-dp${qa()}`, { idempotencyKey: key() })
    expect(res.status).toBe(409)
  })

  test('a cashier cannot pay money out (refund.approve)', async () => {
    const id = await storeCancelled(10000)
    const res = await call('post', `/bakery/orders/${id}/refund-dp${qa()}`, { idempotencyKey: key() }, kasirToken)
    expect(res.status).toBe(403)
    expect((await ledger(id)).filter((r) => Number(r.amount) < 0)).toHaveLength(0)
  })
})
