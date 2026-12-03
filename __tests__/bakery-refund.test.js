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
  tenant = await db.tenant.create({ code: `bkr-rf-${RUN}`, name: `Bakery Refund ${RUN}`, businessType: 'bakery' })
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  const locationId = Number(rows[0].id)
  store = await db.location.create({
    id: locationId,
    store: locationId,
    tenantId: tenant.id,
    name: `BKR_RF_STORE_${RUN}`,
    status: 'active',
    businessType: 'bakery',
    timezone: 'Asia/Jakarta'
  })
  category = await db.category.create({ name: `BKR_RF_CAT_${RUN}`, status: 'active', tenantId: tenant.id })
  admin = await db.user.create({
    userName: `bkr_rf_admin_${RUN}`,
    email: `bkr_rf_admin_${RUN}@t.test`,
    roleType: 'super_admin',
    userType: 'admin',
    store: store.id,
    status: 'active',
    fullName: 'Bakery Refund Admin'
  })
  adminToken = await signSessionToken({ id: admin.id, userName: admin.userName, roleType: 'super_admin', store: store.id }, JWT_SECRET)
  product = await db.product.create({
    nameProduct: `Roti Refund ${RUN}`,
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
  try { await db.sales_return_item.destroy({ where: {}, force: true }) } catch {}
  try { await db.sales_return.destroy({ where: {}, force: true }) } catch {}
  try { await db.bakery_status_history.destroy({ where: {}, force: true }) } catch {}
  try { await db.bakery_order.destroy({ where: { store: store.id }, force: true }) } catch {}
  try { await db.transaction.destroy({ where: {}, force: true }) } catch {}
  try { await db.order_item.destroy({ where: {}, force: true }) } catch {}
  try { await db.order.destroy({ where: { store: store.id }, force: true }) } catch {}
  try { await db.product.destroy({ where: { id: product.id }, force: true }) } catch {}
  try { await db.category.destroy({ where: { id: category.id }, force: true }) } catch {}
  try { await db.cashRegister.destroy({ where: { store: store.id }, force: true }) } catch {}
  try { await db.user.destroy({ where: { id: admin.id }, force: true }) } catch {}
  try { await db.location.destroy({ where: { id: store.id }, force: true }) } catch {}
  try { await db.tenant.destroy({ where: { id: tenant.id }, force: true }) } catch {}
})

const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` })

const moveTo = async (id, status, key) => {
  const res = await request(app)
    .patch(`/bakery/orders/${id}/status`)
    .set(asAdmin())
    .send({ store: store.id, status, idempotencyKey: `${key}-${RUN}` })
  expect(res.status).toBe(200)
}

describe('refund bakery lunas lewat jalur sales return POS', () => {
  test('order lunas yang direfund penuh ditandai refunded tanpa mengubah status produksi', async () => {
    const created = await request(app)
      .post('/bakery/orders')
      .set(asAdmin())
      .send({
        store: store.id,
        idempotencyKey: `rf-create-${RUN}`,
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
    expect(created.body.refundedAmount).toBe(0)

    const orderId = created.body.id
    await moveTo(orderId, 'CONFIRMED', 'rf-confirm')
    await moveTo(orderId, 'IN_PRODUCTION', 'rf-prod')
    await moveTo(orderId, 'READY', 'rf-ready')
    await moveTo(orderId, 'PICKED_UP', 'rf-picked')

    const paidOrder = await request(app)
      .get(`/bakery/orders/${orderId}`)
      .set(asAdmin())
      .query({ store: store.id })
    expect(paidOrder.status).toBe(200)
    expect(paidOrder.body.orderId).toBeTruthy()
    expect(paidOrder.body.items[0].orderItemId).toBeTruthy()
    expect(paidOrder.body.refundedAmount).toBe(0)
    expect(paidOrder.body.refunds).toEqual([])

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
        idempotencyKey: `rf-return-${RUN}`
      })
    expect(salesReturn.status).toBe(201)
    expect(salesReturn.body.data.refundAmount).toBe(50000)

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
    expect(refunded.body.processStatus).toBe('PICKED_UP')
    expect(refunded.body.paymentStatus).toBe('refunded')
    expect(refunded.body.refundedAmount).toBe(50000)
    expect(refunded.body.paidAmount).toBe(0)
    expect(refunded.body.refunds).toHaveLength(1)
    expect(refunded.body.refunds[0]).toEqual(
      expect.objectContaining({ amount: 50000, method: 'cash' })
    )
  })
})
