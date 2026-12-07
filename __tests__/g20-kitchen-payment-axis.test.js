process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const unique = (prefix) =>
  `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

// G-20 (register P2, finding O-3, DR-08): fulfilment and payment are
// independent axes. The kitchen cascade moves an order's `status` from
// `paid` to `preparing`/`ready`/`served`, so any consumer that still treats
// `status = 'paid'` as "this order is a settled sale" drops every order the
// kitchen has touched. Payment truth is `paymentStatus` (ledger-derived,
// DR-23); this test pins the two F&B consumers that still used `status`.

let store = null
let category = null
let adminToken = null
let superToken = null
let product = null

const productIds = []
const stores = []
const orderIds = []
const userIds = []

async function makeStore(name) {
  const loc = await db.location.create(
    await withTestTenant({ name: name || unique('G20_STORE'), status: 'active' })
  )
  stores.push(loc.id)
  return loc
}

async function seedDirectOrder(storeId, status, paymentStatus) {
  const order = await db.order.create({
    orderNumber: unique('G20-ORD'),
    store: storeId,
    status,
    paymentStatus,
    subTotal: 0,
    totalQuantity: 1,
    totalPrice: 0,
    totalCovers: 1,
    source: 'pos'
  })
  orderIds.push(order.id)
  return order
}

async function createPaidOrder(customerId) {
  const res = await request(app)
    .post('/order/create')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(
      withIdempotencyKey({
        store: store.id,
        items: [{ product: product.id, quantity: 1, productName: 'g20' }],
        paymentMethod: 'cash',
        cashierName: 'G20 Cashier',
        ...(customerId ? { customerId } : {}),
        idempotencyKey: unique('g20sell')
      })
    )
  if (res.status !== 201) {
    throw new Error('sale setup failed: ' + JSON.stringify(res.body))
  }
  return res.body.data
}

const setItemStatus = (orderId, itemId, itemStatus) =>
  request(app)
    .put('/order/update-item-status')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id: orderId, itemId, itemStatus })

const archive = (token, id, reason) =>
  request(app)
    .post('/location/archive-location')
    .set('Authorization', `Bearer ${token}`)
    .send({ id, reason })

beforeAll(async () => {
  store = await makeStore(unique('G20_MAIN'))
  await db.taxConfig.destroy({ where: { store: store.id }, force: true })
  await db.taxConfig.create({
    name: unique('G20_PPN'),
    rate: 11,
    type: 'ppn',
    status: 'active',
    store: store.id
  })
  category = await db.category.create({ name: unique('G20_CAT') })
  product = await db.product.create({
    nameProduct: unique('G20_PROD'),
    category: category.id,
    price: 12000,
    stock: 50
  })
  productIds.push(product.id)
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 50 })

  const admin = await db.user.create({
    userName: unique('g20_admin'),
    email: `${unique('g20_admin')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  userIds.push(admin.id)
  adminToken = await signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )

  const superUser = await db.user.create({
    userName: unique('g20_super'),
    email: `${unique('g20_super')}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  userIds.push(superUser.id)
  superToken = await signSessionToken(
    { id: superUser.id, userName: superUser.userName, roleType: 'super_admin', store: null },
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
  await db.cashRegister.destroy({ where: { store: stores }, force: true })
  await db.taxConfig.destroy({ where: { store: stores }, force: true })
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.transaction.destroy({ where: {}, force: true })
  await db.sales_return_item.destroy({ where: {}, force: true })
  await db.sales_return.destroy({ where: { store: stores }, force: true })
  await db.order_item.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: {}, force: true })
  await db.order.destroy({ where: { store: stores }, force: true })
  await db.best_selling.destroy({ where: { store: stores }, force: true })
  await db.product_store_stock.destroy({ where: { store: stores }, force: true })
  await db.product.destroy({ where: { id: productIds }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.auditLog.destroy({
    where: { entity: 'location', entityId: stores },
    force: true,
    __auditMaintenance: true
  })
  await db.authorizationContextSession.destroy({ where: { userId: userIds } })
  await db.user.destroy({ where: { id: userIds }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

describe('G-20 fulfilment vs payment axes', () => {
  test('the kitchen cascade moves status paid -> served but keeps paymentStatus paid', async () => {
    const order = await createPaidOrder()
    const before = await db.order.findByPk(order.id)
    expect(before.status).toBe('paid')
    expect(before.paymentStatus).toBe('paid')

    const res = await setItemStatus(order.id, order.items[0].id, 'served')
    expect(res.status).toBe(200)

    const after = await db.order.findByPk(order.id)
    expect(after.status).toBe('served')
    expect(after.paymentStatus).toBe('paid')
  })

  test('a served-and-paid order no longer blocks archiving its outlet', async () => {
    const outlet = await makeStore(unique('G20_SERVED_PAID'))
    await seedDirectOrder(outlet.id, 'served', 'paid')

    const res = await archive(superToken, outlet.id, 'outlet retired')
    expect(res.status).toBe(200)
    expect((await db.location.findByPk(outlet.id)).status).toBe('archived')
  })

  test('a served but unsettled order still blocks archiving (guard)', async () => {
    const outlet = await makeStore(unique('G20_SERVED_UNPAID'))
    await seedDirectOrder(outlet.id, 'served', 'partially_paid')

    const res = await archive(superToken, outlet.id, 'outlet retired')
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('STORE_HAS_UNSETTLED_ORDERS')
    expect((await db.location.findByPk(outlet.id)).status).toBe('active')
  })

  test('a served-and-paid order reads as completed in the member history', async () => {
    const member = await db.member.create({
      name: unique('G20_MEMBER'),
      phoneNumber: `08${Math.floor(1e9 + Math.random() * 8e9)}`,
      store: store.id,
      status: 'active'
    })
    const order = await createPaidOrder(member.id)
    const set = await setItemStatus(order.id, order.items[0].id, 'served')
    expect(set.status).toBe(200)

    const res = await request(app)
      .get(`/member/get-member/${member.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(res.status).toBe(200)
    const tx = (res.body.data.transactions || []).find((t) => t.id === order.id)
    expect(tx).toBeTruthy()
    expect(tx.status).toBe('completed')
  })
})
