process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const SUFFIX = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

let store, user, token, supplier, meat

const post = (path, body) =>
  request(app).post(path).set('Authorization', `Bearer ${token}`).send({ store: store.id, ...body })
const order = (quantity, price) =>
  post('/purchase-order/create', {
    status: 'ordered',
    items: [
      {
        ingredient: meat.id,
        ingredientName: meat.name,
        supplier: supplier.id,
        quantity,
        price,
        unit: 'kg',
        conversionToBase: 1000
      }
    ]
  })
const receive = (purchaseOrderId, qtyReceived, extra = {}) =>
  post('/goods-receipt/create', {
    purchaseOrderId,
    supplier: supplier.id,
    items: [
      {
        ingredient: meat.id,
        ingredientName: meat.name,
        qtyReceived,
        unit: 'kg',
        conversionToBase: 1000,
        costPrice: 12345
      }
    ],
    ...extra
  })
const stock = async () => Number((await db.ingredient.findByPk(meat.id)).stock)

beforeAll(async () => {
  store = await db.location.create(
    await withTestTenant({ name: `PUR_NUM_${SUFFIX}`, status: 'active' })
  )
  supplier = await db.supplier.create({
    store: [store.id],
    name: `PUR_NUM_SUP_${SUFFIX}`,
    phone: '0812000111',
    status: 'active'
  })
  meat = await db.ingredient.create({
    store: store.id,
    name: `PUR_NUM_MEAT_${SUFFIX}`,
    stock: 0,
    minStock: 0,
    unit: 'kg',
    baseUnit: 'gram',
    conversionFactor: 1000,
    costPrice: 0,
    status: 'active'
  })
  user = await db.user.create({
    userName: `pur_num_${SUFFIX}`,
    email: `pur_num_${SUFFIX}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
})

test('0,35 kg × Rp12.345 is ordered, received and paid in whole rupiah', async () => {
  const po = await order(0.35, 12345)
  expect(po.status).toBe(201)
  const saved = await db.purchase_order.findByPk(po.body.data.id)
  expect(Number(saved.totalAmount)).toBe(4321)
  expect(Number(saved.finalAmount)).toBe(4321)

  const receipt = await receive(saved.id, 0.35)
  expect(receipt.status).toBe(201)
  expect(await stock()).toBe(350)

  const payment = await post('/purchase-payment/create', {
    purchaseOrder: saved.id,
    supplier: supplier.id,
    paymentMethod: 'cash',
    amount: 4321
  })
  expect(payment.status).toBe(201)
})

test('a receipt in which nothing arrived is refused', async () => {
  const before = await db.goodsReceipt.count({ where: { store: store.id } })
  const res = await receive(null, 0)
  expect(res.status).toBe(400)
  expect(res.body.message).toMatch(/more than zero/)
  expect(await db.goodsReceipt.count({ where: { store: store.id } })).toBe(before)
})

test('a quantity too large for the stock column is explained and changes nothing', async () => {
  const before = await stock()
  const res = await receive(null, 1000)
  expect(res.status).toBe(422)
  expect(res.body.message).toMatch(/terlalu besar/)
  expect(await stock()).toBe(before)
})
