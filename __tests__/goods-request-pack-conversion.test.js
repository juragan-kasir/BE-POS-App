process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const SUFFIX = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

let store = null
let category = null
let bread = null
let supplier = null
let admin = null
let token = null

const call = (method, url, body) =>
  request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body)

// Request -> approve -> the purchase order lines it produced.
const approvedLines = async (items) => {
  const created = await call('post', '/goods-request/create', {
    store: store.id,
    items: items.map((it) => ({ supplier: supplier.id, ...it }))
  })
  expect(created.status).toBe(201)
  const approved = await call(
    'patch',
    `/goods-request/status/${created.body.data.id}`,
    { store: store.id, status: 'approved' }
  )
  expect(approved.status).toBe(200)
  const order = await db.purchase_order.findOne({
    where: { store: store.id },
    order: [['id', 'DESC']]
  })
  return db.purchase_order_item.findAll({
    where: { purchaseOrder: order.id },
    order: [['id', 'ASC']]
  })
}

beforeAll(async () => {
  store = await db.location.create(
    await withTestTenant({ name: `GRQ_PACK_${SUFFIX}`, status: 'active' })
  )
  category = await db.ingredientCategory.create({
    store: store.id,
    name: `GRQ_PACK_CAT_${SUFFIX}`,
    status: 'active'
  })
  bread = await db.ingredient.create({
    store: store.id,
    category: category.id,
    name: `Roti 100% ${SUFFIX}`,
    stock: 0,
    minStock: 0,
    unit: 'pack',
    baseUnit: 'lembar',
    conversionFactor: 10,
    costPrice: 15000,
    status: 'active'
  })
  supplier = await db.supplier.create({
    store: store.id,
    name: `GRQ_PACK_SUP_${SUFFIX}`,
    status: 'active'
  })
  admin = await db.user.create({
    userName: `grq_pack_${SUFFIX}`,
    password: 'x',
    email: `grq-pack-${SUFFIX}@example.test`,
    roleType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken(
    { id: admin.id, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
})

afterAll(async () => {
  if (store) {
    const where = { store: store.id }
    const orders = await db.purchase_order.findAll({ where, attributes: ['id'] })
    const requests = await db.goodsRequest.findAll({ where, attributes: ['id'] })
    await db.purchase_order_item.destroy({
      where: { purchaseOrder: orders.map((o) => o.id) },
      force: true
    })
    await db.goodsRequestItem.destroy({
      where: { goodsRequest: requests.map((r) => r.id) },
      force: true
    })
    await db.goodsRequest.destroy({ where, force: true })
    await db.purchase_order.destroy({ where, force: true })
    await db.ingredient.destroy({ where, force: true })
    await db.ingredientCategory.destroy({ where, force: true })
  }
  await db.sequelize.close()
})

describe('an approved goods request keeps the ingredient pack size', () => {
  test('5 packs of bread become 5 x 10 slices on the purchase order', async () => {
    const [byName, byId] = [
      (await approvedLines([
        { ingredientName: ` ${bread.name.toUpperCase()} `, qty: 5, unit: 'pack' }
      ]))[0],
      (await approvedLines([
        { ingredient: bread.id, ingredientName: bread.name, qty: 5, unit: 'pack' }
      ]))[0]
    ]
    expect(Number(byName.conversionToBase)).toBe(10)
    expect(Number(byId.conversionToBase)).toBe(10)
  })

  test('slices, an unknown unit and an unknown ingredient stay 1', async () => {
    const lines = await approvedLines([
      { ingredientName: bread.name, qty: 5, unit: 'lembar' },
      { ingredientName: `Selai ${SUFFIX}`, qty: 5, unit: 'pack' }
    ])
    expect(lines.map((l) => Number(l.conversionToBase))).toEqual([1, 1])
  })
})
