process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// Audit 2026-12-26: stock is kept in gram and bought in kg. A receipt of 3 kg
// read "+3.000 kg" in the stock history, and the automatic purchase for a
// shortage of 5.000 gram ordered 5.000 kg at the price per kg.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const USER_ID = 98262

let store
let ingredient
let token

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `UNIT_STORE_${RUN}`, status: 'active' }))
  await db.user.create({
    id: USER_ID,
    userName: `unit_admin_${RUN}`,
    email: `unit-${RUN}@test.com`,
    fullName: 'Unit Admin',
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken(
    { id: USER_ID, userName: `unit_admin_${RUN}`, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  ingredient = await db.ingredient.create({
    name: `Daging ${RUN}`,
    store: store.id,
    unit: 'kg',
    baseUnit: 'gram',
    conversionFactor: 1000,
    stock: 0,
    minStock: 5000,
    costPrice: 128000,
    status: 'active'
  })
})

afterAll(async () => {
  const orders = await db.purchase_order.findAll({ where: { store: store.id }, attributes: ['id'] })
  const ids = orders.map((o) => o.id)
  await db.stock_history.destroy({ where: { store: store.id }, force: true })
  await db.goodsReceiptItem.destroy({ where: { ingredientName: ingredient.name }, force: true })
  await db.goodsReceipt.destroy({ where: { store: store.id }, force: true })
  await db.purchase_order_item.destroy({ where: { purchaseOrder: ids }, force: true })
  await db.purchase_order.destroy({ where: { id: ids }, force: true })
  await db.ingredient.destroy({ where: { id: ingredient.id }, force: true })
  await db.user.destroy({ where: { id: USER_ID }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
  await db.sequelize.close()
})

const call = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${token}`)

test('the low stock list shows the shortage in the stock unit', async () => {
  const res = await call('get', '/stock-history/low-stock-all')
  expect(res.status).toBe(200)
  const row = JSON.stringify(res.body)
  expect(row).toContain('"unit":"gram"')
  expect(row).not.toContain('"unit":"kg"')
})

test('the automatic purchase of a 5.000 gram shortage orders 5 kg, not 5.000 kg', async () => {
  const res = await call('post', '/stock-history/auto-generate-po').send({})
  expect(res.status).toBeLessThan(300)
  const [item] = await db.purchase_order_item.findAll({ where: { ingredient: ingredient.id } })
  expect(Number(item.quantity)).toBe(5)
  expect(item.unit).toBe('kg')
  expect(Number(item.conversionToBase)).toBe(1000)
  expect(Number(item.total)).toBe(640000)
})

test('a receipt of 1,5 kg reads 1.500 gram in the stock history', async () => {
  const receipt = await call('post', '/goods-receipt/create').send({
    store: store.id,
    items: [
      {
        ingredient: ingredient.id,
        ingredientName: ingredient.name,
        qtyReceived: 1.5,
        unit: 'kg',
        conversionToBase: 1000,
        qtyStock: 1500,
        costPrice: 128000,
        price: 128000
      }
    ]
  })
  expect(receipt.status).toBe(201)
  const stored = await db.stock_history.findOne({ where: { ingredient: ingredient.id } })
  expect(Number(stored.quantityChange)).toBe(1500)
  expect(stored.unit).toBe('gram')

  // Rows written before this fix carry the buying unit: the list corrects them.
  await stored.update({ unit: 'kg' })
  const res = await call('get', '/stock-history/get-all?itemType=ingredient')
  expect(res.status).toBe(200)
  expect(res.body.data[0].unit).toBe('gram')
})
