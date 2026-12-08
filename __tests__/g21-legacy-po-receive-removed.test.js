process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// G-21: the legacy `PUT /purchase-order/receive/:id` endpoint bypassed the
// goods-receipt pipeline entirely — no conversion, no idempotency key, no
// accounting journal. It is gone; goods receipt is the only receive path.
// This guards against the route silently coming back.
let location = null
let category = null
let product = null
let adminToken = null

beforeAll(async () => {
  location = await db.location.create(
    await withTestTenant({ name: 'G21_LEGACY_RECEIVE_STORE', status: 'active' })
  )
  category = await db.category.create({ name: 'G21_LEGACY_RECEIVE_CATEGORY' })
  product = await db.product.create({
    nameProduct: 'G21_LEGACY_RECEIVE_PRODUCT',
    category: category.id,
    price: 8000,
    costPrice: 5000,
    stock: 0
  })
  await db.user.create({
    id: 7341,
    userName: 'admin_g21_legacy_receive',
    email: 'g21-7341-legacy-po-receive@test.com',
    roleType: 'admin',
    userType: 'admin',
    store: location.id,
    status: 'active',
    fullName: 'admin_g21_legacy_receive'
  })
  adminToken = await signSessionToken(
    { id: 7341, userName: 'admin_g21_legacy_receive', roleType: 'admin', store: location.id },
    JWT_SECRET
  )
})

afterAll(async () => {
  await db.user.destroy({ where: { id: [7341] }, force: true })
  await db.accounting_outbox.destroy({ where: { store: location.id }, force: true })
  await db.journal_entry_line.destroy({ where: {}, force: true })
  await db.journal_entry.destroy({ where: { store: location.id } })
  await db.product_batch_stock.destroy({ where: {}, force: true })
  await db.product_batch.destroy({ where: { product: product?.id }, force: true })
  await db.stock_history.destroy({ where: { product: product?.id }, force: true })
  await db.product_store_stock.destroy({ where: { product: product?.id }, force: true })
  await db.goodsReceiptItem.destroy({ where: {}, force: true })
  await db.goodsReceipt.destroy({ where: { store: location.id }, force: true })
  await db.purchase_order_item.destroy({ where: {}, force: true })
  await db.purchase_order.destroy({ where: { store: location.id }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.location.destroy({ where: { id: location?.id }, force: true })
})

describe('G-21 — legacy PUT /purchase-order/receive/:id is removed', () => {
  test('the legacy receive route 404s; goods receipt is the only receive path', async () => {
    const createRes = await request(app)
      .post('/purchase-order/create')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        store: location.id,
        status: 'ordered',
        items: [{ product: product.id, quantity: 5, price: 5000 }]
      })
    expect(createRes.status).toBe(201)
    const po = createRes.body.data
    const poItemId = po.items[0].id

    const legacyRes = await request(app)
      .put(`/purchase-order/receive/${po.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ id: poItemId, product: product.id, receivedQuantity: 5 }] })
    expect(legacyRes.status).toBe(404)

    // Nothing was received by the rejected legacy call.
    const poItemAfterReject = await db.purchase_order_item.findByPk(poItemId)
    expect(Number(poItemAfterReject.receivedQuantity)).toBe(0)
    const productAfterReject = await db.product.findByPk(product.id)
    expect(Number(productAfterReject.stock)).toBe(0)

    // The supported path still receives the same PO.
    const grRes = await request(app)
      .post('/goods-receipt/create')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        store: location.id,
        purchaseOrderId: po.id,
        status: 'completed',
        items: [
          {
            purchaseOrderItem: poItemId,
            product: product.id,
            qtyReceived: 5,
            price: 5000
          }
        ]
      })
    expect(grRes.status).toBe(201)

    const order = await db.purchase_order.findByPk(po.id)
    expect(order.status).toBe('received')
    const productAfter = await db.product.findByPk(product.id)
    expect(Number(productAfter.stock)).toBe(5)
  })
})
