process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()

let tenant, store, category, admin, adminToken, product

beforeAll(async () => {
  tenant = await db.tenant.create({ code: `rv6-note-${RUN}`, name: `RV6 Note ${RUN}`, businessType: 'bakery' })
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  const locationId = Number(rows[0].id)
  store = await db.location.create({
    id: locationId,
    store: locationId,
    tenantId: tenant.id,
    name: `RV6_NOTE_STORE_${RUN}`,
    status: 'active',
    businessType: 'bakery',
    timezone: 'Asia/Jakarta'
  })
  category = await db.category.create({ name: `RV6_NOTE_CAT_${RUN}`, status: 'active', tenantId: tenant.id })
  admin = await db.user.create({
    userName: `rv6_note_admin_${RUN}`,
    email: `rv6_note_admin_${RUN}@t.test`,
    roleType: 'super_admin',
    userType: 'admin',
    store: store.id,
    status: 'active',
    fullName: 'RV6 Note Admin'
  })
  adminToken = await signSessionToken({ id: admin.id, userName: admin.userName, roleType: 'super_admin', store: store.id }, JWT_SECRET)
  product = await db.product.create({
    nameProduct: `Roti Note ${RUN}`,
    category: category.id,
    price: 25000,
    unit: 'pcs',
    tenantId: tenant.id,
    status: 'active',
    isAvailable: true,
    store: store.id
  })
  await db.product_store.create({ product: product.id, store: store.id })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 100 })
  await db.cashRegister.create({ store: store.id, user: admin.id, status: 'open', openingBalance: 0, openedAt: new Date() })
})

afterAll(async () => {
  const orders = await db.order.findAll({ where: { store: store.id }, attributes: ['id'] }).catch(() => [])
  const orderIds = orders.map((o) => o.id)
  const bakeryOrders = await db.bakery_order.findAll({ where: { store: store.id }, attributes: ['id'] }).catch(() => [])
  const bakeryOrderIds = bakeryOrders.map((o) => o.id)
  const returns = await db.sales_return.findAll({ where: { store: store.id }, attributes: ['id'] }).catch(() => [])
  const returnIds = returns.map((r) => r.id)
  if (orderIds.length) {
    await db.sales_return_item.destroy({ where: { salesReturn: returnIds }, force: true }).catch(() => {})
    await db.transaction.destroy({ where: { order: orderIds }, force: true }).catch(() => {})
    await db.order_item.destroy({ where: { order: orderIds }, force: true }).catch(() => {})
  }
  await db.sales_return.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  if (bakeryOrderIds.length) {
    await db.bakery_status_history.destroy({ where: { bakeryOrderId: bakeryOrderIds }, force: true }).catch(() => {})
  }
  await db.bakery_order.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.order.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.product_store_stock.destroy({ where: { store: store.id, product: product.id }, force: true }).catch(() => {})
  await db.product_store.destroy({ where: { store: store.id, product: product.id }, force: true }).catch(() => {})
  await db.product.destroy({ where: { id: product.id }, force: true }).catch(() => {})
  await db.category.destroy({ where: { id: category.id }, force: true }).catch(() => {})
  await db.cashRegister.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.user.destroy({ where: { id: admin.id }, force: true }).catch(() => {})
  await db.location.destroy({ where: { id: store.id }, force: true }).catch(() => {})
  await db.tenant.destroy({ where: { id: tenant.id }, force: true }).catch(() => {})
})

const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` })

const moveTo = async (id, status, key) => {
  const res = await request(app)
    .patch(`/bakery/orders/${id}/status`)
    .set(asAdmin())
    .send({ store: store.id, status, idempotencyKey: `${key}-${RUN}` })
  expect(res.status).toBe(200)
}

test('refund note carries REFUND_FOR_RETURN code and params, legacy note stays', async () => {
  const created = await request(app)
    .post('/bakery/orders')
    .set(asAdmin())
    .send({
      store: store.id,
      idempotencyKey: `rv6-note-create-${RUN}`,
      customerName: 'Sari',
      customerPhone: '081200000001',
      fulfillmentType: 'pickup',
      scheduledAt: new Date(Date.now() + 86400000).toISOString(),
      items: [{ productId: product.id, qty: 2 }],
      dpAmount: 50000,
      dpMethod: 'cash'
    })
  expect(created.status).toBe(201)
  expect(created.body.paymentStatus).toBe('paid')

  const orderId = created.body.id
  await moveTo(orderId, 'CONFIRMED', 'rv6-note-confirm')
  await moveTo(orderId, 'IN_PRODUCTION', 'rv6-note-prod')
  await moveTo(orderId, 'READY', 'rv6-note-ready')
  await moveTo(orderId, 'PICKED_UP', 'rv6-note-picked')

  const paidOrder = await request(app)
    .get(`/bakery/orders/${orderId}`)
    .set(asAdmin())
    .query({ store: store.id })
  expect(paidOrder.status).toBe(200)

  const salesReturn = await request(app)
    .post(`/pos/order/${paidOrder.body.orderId}/return`)
    .set(asAdmin())
    .query({ store: store.id })
    .send({
      items: paidOrder.body.items.map((it) => ({
        productId: it.productId,
        orderItemId: Number(it.orderItemId),
        qty: it.qty,
        unit: it.unit
      })),
      reason: 'Pesanan dibatalkan pelanggan',
      refundMethod: 'cash',
      restock: false,
      idempotencyKey: `rv6-note-return-${RUN}`
    })
  expect(salesReturn.status).toBe(201)

  const approved = await request(app)
    .patch(`/sales-return/approve/${salesReturn.body.data.id}`)
    .set(asAdmin())
    .query({ store: store.id })
    .send({})
  expect(approved.status).toBe(200)

  const refunded = await request(app)
    .get(`/bakery/orders/${orderId}`)
    .set(asAdmin())
    .query({ store: store.id })
  expect(refunded.status).toBe(200)
  expect(refunded.body.refunds).toHaveLength(1)
  const refund = refunded.body.refunds[0]
  expect(refund.note).toMatch(/^Refund for return /)
  expect(refund.noteCode).toBe('REFUND_FOR_RETURN')
  expect(refund.noteParams).toEqual({
    returnNumber: salesReturn.body.data.returnNumber,
    settlementId: expect.any(Number)
  })
})
