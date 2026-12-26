process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { getIngredientStockRecording } = require('../api/service/stockMutationService')

// Page-by-page audit 2026-12-26: with three outlets the best seller report
// listed the same menu three times, each line carrying the revenue of all
// three, so the total was three times the real one. Report subtitles showed
// outlet ids, and a processing result was flagged as unverified stock.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const USER_ID = 98261

let tenantId
let stores
let category
let product
let ingredient
let token

beforeAll(async () => {
  const first = await withTestTenant({ name: `Cabang Pusat ${RUN}`, status: 'active' })
  tenantId = first.tenantId
  stores = [
    await db.location.create(first),
    await db.location.create({ ...first, name: `Cabang Utara ${RUN}` })
  ]
  category = await db.category.create({ name: `AUDIT_CAT_${RUN}` })
  product = await db.product.create({
    nameProduct: `Bakso Urat ${RUN}`,
    category: category.id,
    price: 15000,
    stock: 0
  })
  await db.user.create({
    id: USER_ID,
    userName: `audit_owner_${RUN}`,
    email: `audit-${RUN}@test.com`,
    fullName: 'Audit Owner',
    roleType: 'super_admin',
    userType: 'admin',
    store: stores[0].id,
    status: 'active'
  })
  await db.tenantMembership.create({ userId: USER_ID, tenantId, role: 'tenant_admin', status: 'ACTIVE' })
  token = await signSessionToken(
    { id: USER_ID, userName: `audit_owner_${RUN}`, roleType: 'super_admin', store: stores[0].id },
    JWT_SECRET
  )
  for (const [i, store] of stores.entries()) {
    const quantity = i + 2
    const order = await db.order.create({
      orderNumber: `AUD-${RUN}-${i}`,
      store: store.id,
      status: 'paid',
      paymentStatus: 'paid',
      subTotal: 15000 * quantity,
      totalQuantity: quantity,
      totalPrice: 15000 * quantity,
      source: 'pos'
    })
    await db.order_item.create({
      order: order.id,
      product: product.id,
      productName: product.nameProduct,
      quantity,
      price: 15000,
      totalPrice: 15000 * quantity,
      status: 'served'
    })
    await db.best_selling.create({
      store: store.id,
      productId: product.id,
      nameProduct: product.nameProduct,
      totalSelling: quantity
    })
  }
  ingredient = await db.ingredient.create({
    name: `Butir Bakso ${RUN}`,
    store: stores[0].id,
    unit: 'butir',
    baseUnit: 'butir',
    conversionFactor: 1,
    stock: 100,
    status: 'active'
  })
})

afterAll(async () => {
  const ids = stores.map((s) => s.id)
  await db.stock_history.destroy({ where: { ingredient: ingredient.id }, force: true })
  await db.ingredient.destroy({ where: { id: ingredient.id }, force: true })
  await db.best_selling.destroy({ where: { store: ids }, force: true })
  await db.order_item.destroy({ where: { product: product.id }, force: true })
  await db.order.destroy({ where: { store: ids }, force: true })
  await db.product.destroy({ where: { id: product.id }, force: true })
  await db.category.destroy({ where: { id: category.id }, force: true })
  await db.tenantMembership.destroy({ where: { userId: USER_ID }, force: true })
  await db.user.destroy({ where: { id: USER_ID }, force: true })
  await db.location.destroy({ where: { id: ids }, force: true })
  await db.sequelize.close()
})

const get = (url) => request(app).get(url).set('Authorization', `Bearer ${token}`)

test('a menu sold at two outlets is one line with its sales and revenue once', async () => {
  const res = await get('/report/best-seller')
  expect(res.status).toBe(200)
  const { bestSellers, summary } = res.body.data
  expect(bestSellers).toHaveLength(1)
  expect(bestSellers[0]).toMatchObject({ id: product.id, sold: 5, revenue: 75000 })
  expect(summary).toMatchObject({ totalUnitsSold: 5, totalRevenue: 75000 })
})

test('the export adds them up the same way and names the outlets', async () => {
  const res = await get('/report/data/bestSeller')
  expect(res.status).toBe(200)
  const body = JSON.stringify(res.body)
  expect(res.body.data.rows).toHaveLength(1)
  expect(Number(res.body.data.rows[0].revenue)).toBe(75000)
  expect(body).toContain(`Cabang Pusat ${RUN}, Cabang Utara ${RUN}`)
})

test('the output of a processing run counts as recorded stock, its input does not', async () => {
  const move = (quantityChange) =>
    db.stock_history.create({
      ingredient: ingredient.id,
      store: stores[0].id,
      referenceType: 'production',
      quantityBefore: 100,
      quantityChange,
      quantityAfter: 100 + quantityChange,
      unit: 'butir'
    })
  await move(-10)
  expect((await getIngredientStockRecording([ingredient.id])).has(ingredient.id)).toBe(false)
  await move(100)
  expect((await getIngredientStockRecording([ingredient.id])).has(ingredient.id)).toBe(true)
})
