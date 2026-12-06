process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// G-17 (DR-05): outlet closure is archive-only. The legacy hard-delete route
// is disabled — it answers 410 OUTLET_HARD_DELETE_DISABLED and mutates
// nothing, so the location, its orders, catalog assignments and stock shadows
// all survive. Archive (POST /location/archive-location) is the only closure
// path.

let store = null
let category = null
let product = null
let order = null
let superToken = null
let kasirToken = null

const superId = 7991
const kasirId = 7992
const auth = (token) => ({ Authorization: `Bearer ${token}` })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `LOCDEL_STORE_${Date.now()}`, status: 'active' }))
  category = await db.category.create({ name: `LOCDEL_CAT_${Date.now()}` })
  product = await db.product.create({
    nameProduct: `LOCDEL_PROD_${Date.now()}`,
    category: category.id,
    price: 20000,
    stock: 50,
    inventoryMode: 'stocked'
  })
  await db.product_store.create({ product: product.id, store: store.id })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 50 })
  await db.user.create({
    id: superId,
    userName: `locdel_super_${Date.now()}`,
    email: `locdel_super_${Date.now()}@test.com`,
    roleType: 'super_admin',
    userType: 'super_admin',
    store: null,
    status: 'active',
    fullName: 'LocDel Super'
  })
  await db.user.create({
    id: kasirId,
    userName: `locdel_kasir_${Date.now()}`,
    email: `locdel_kasir_${Date.now()}@test.com`,
    roleType: 'kasir',
    userType: 'user',
    store: store.id,
    status: 'active',
    fullName: 'LocDel Kasir'
  })
  superToken = await signSessionToken(
    { id: superId, userName: 'locdel_super', roleType: 'super_admin', store: null },
    JWT_SECRET
  )
  kasirToken = await signSessionToken(
    { id: kasirId, userName: 'locdel_kasir', roleType: 'kasir', store: store.id },
    JWT_SECRET
  )
  // An unpaid order: it must survive the refused hard delete as-is.
  order = await db.order.create({
    orderNumber: `LOCDEL-${Date.now()}`,
    store: store.id,
    status: 'pending',
    paymentStatus: 'unpaid',
    subTotal: 20000,
    totalQuantity: 1,
    totalPrice: 20000,
    paymentMethod: 'cash',
    source: 'pos'
  })
})

afterAll(async () => {
  await db.stock_history.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.order_item.destroy({ where: {}, force: true }).catch(() => {})
  await db.transaction.destroy({ where: {}, force: true }).catch(() => {})
  await db.order_status.destroy({ where: {}, force: true }).catch(() => {})
  await db.order.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.product_store.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.product_store_stock.destroy({ where: { store: store.id }, force: true }).catch(() => {})
  await db.product.destroy({ where: { id: product.id }, force: true }).catch(() => {})
  await db.category.destroy({ where: { id: category.id }, force: true }).catch(() => {})
  await db.user.destroy({ where: { id: [superId, kasirId] }, force: true }).catch(() => {})
  await db.location.destroy({ where: { id: store.id }, force: true }).catch(() => {})
})

describe('G-17 — legacy outlet hard delete is disabled', () => {
  test('super_admin hard delete → 410 and nothing is mutated', async () => {
    const before = await db.order.findByPk(order.id)

    const res = await request(app)
      .delete('/location/delete-location')
      .set(auth(superToken))
      .send({ id: `loc-${store.id}` })

    expect(res.status).toBe(410)
    expect(res.body.code).toBe('OUTLET_HARD_DELETE_DISABLED')

    // Location still present (not even soft-deleted).
    expect(await db.location.findByPk(store.id)).not.toBeNull()

    // The order survives unchanged (the cascade never ran).
    const after = await db.order.findByPk(order.id)
    expect(after.status).toBe(before.status)
    expect(['cancelled', 'void']).not.toContain(after.status)

    // Per-store assignments and stock shadows are untouched.
    expect(await db.product_store.count({ where: { store: store.id } })).toBe(1)
    expect(await db.product_store_stock.count({ where: { store: store.id } })).toBe(1)
    expect(await db.product.findByPk(product.id)).not.toBeNull()
  })

  test('non-super-admin is refused by the role gate (403) and nothing changes', async () => {
    const res = await request(app)
      .delete('/location/delete-location')
      .set(auth(kasirToken))
      .send({ id: `loc-${store.id}` })

    expect(res.status).toBe(403)
    expect(await db.location.findByPk(store.id)).not.toBeNull()
  })
})
