process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// G-12 (audit P-2, BRD HPP): a recipe line quantity must be allowed to be
// fractional (0.5 g of spice, 1.25 ml of sauce), so bom_line.qty is DECIMAL,
// not INTEGER. The authoring endpoint, the stored column, the HPP snapshot
// and the sale deduction all keep the fraction — nothing truncates it.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const TAG = `G12_${Date.now()}`
let seq = 0
const tag = (label) => `${TAG}_${label}_${++seq}`

const created = { users: [], stores: [], products: [], ingredients: [], categories: [] }
let store
let category
let adminToken

const http = (method, path, token) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`)

const makeIngredient = async (overrides = {}) => {
  const ing = await db.ingredient.create({
    store: store.id,
    name: tag('ING'),
    stock: 100,
    unit: 'pcs',
    baseUnit: 'pcs',
    conversionFactor: 1,
    costPrice: 4000,
    status: 'active',
    ...overrides
  })
  created.ingredients.push(ing.id)
  return ing
}

const makeProduct = async (overrides = {}) => {
  const product = await db.product.create({
    nameProduct: tag('MENU'),
    category: category.id,
    price: 20000,
    stock: 0,
    inventoryMode: 'make_to_order',
    ...overrides
  })
  created.products.push(product.id)
  return product
}

const bomOf = (productId) =>
  db.bom_header.findOne({
    where: { productId },
    include: [{ model: db.bom_line, as: 'lines' }]
  })

const stockOf = async (ing) => Number((await db.ingredient.findByPk(ing.id)).stock)

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: tag('STORE'), status: 'active' }))
  created.stores.push(store.id)
  category = await db.category.create({ name: tag('CAT') })
  created.categories.push(category.id)

  const admin = await db.user.create({
    userName: tag('admin'),
    email: `${tag('admin')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active',
    fullName: 'G12 admin'
  })
  created.users.push(admin.id)
  adminToken = await signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )

  await db.taxConfig.create({ name: tag('PPN'), rate: 11, type: 'ppn', status: 'active', store: store.id })
  await db.cashRegister.destroy({ where: { store: store.id, status: 'open' }, force: true })
  await db.cashRegister.create({
    store: store.id,
    user: admin.id,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
})

afterAll(async () => {
  const headers = await db.bom_header.findAll({ where: { productId: created.products }, attributes: ['id'] })
  await db.bom_line.destroy({ where: { bomHeaderId: headers.map((h) => h.id) }, force: true })
  await db.bom_header.destroy({ where: { productId: created.products }, force: true })
  const orders = await db.order.findAll({ where: { store: created.stores }, attributes: ['id'] })
  const orderIds = orders.map((o) => o.id)
  await db.stock_history.destroy({ where: { store: created.stores }, force: true })
  await db.order_item.destroy({ where: { order: orderIds }, force: true })
  await db.transaction.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: { order: orderIds }, force: true })
  await db.order.destroy({ where: { id: orderIds }, force: true })
  await db.cashRegister.destroy({ where: { store: created.stores }, force: true })
  await db.taxConfig.destroy({ where: { store: created.stores }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.product_store_stock.destroy({ where: { product: created.products }, force: true })
  await db.product.destroy({ where: { id: created.products }, force: true })
  await db.ingredient.destroy({ where: { id: created.ingredients }, force: true, paranoid: false })
  await db.category.destroy({ where: { id: created.categories }, force: true })
  await db.location.destroy({ where: { id: created.stores }, force: true })
})

describe('G-12 recipe quantity is decimal, not INTEGER', () => {
  test('the bom_line.qty column is DECIMAL (migration 20261208000002)', async () => {
    const [row] = await db.sequelize.query(
      `SELECT data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'bom_line' AND column_name = 'qty'`,
      { type: db.sequelize.QueryTypes.SELECT }
    )
    expect(['numeric', 'decimal']).toContain(String(row.data_type).toLowerCase())
  })

  test('a fractional quantity is accepted and stored exactly', async () => {
    const ing = await makeIngredient()
    const product = await makeProduct()
    const res = await http('post', '/bom/add', adminToken).send({
      productId: product.id,
      lines: [{ ingredientId: ing.id, qty: 1.25, unit: 'pcs' }]
    })
    expect(res.status).toBe(201)
    const bom = await bomOf(product.id)
    expect(Number(bom.lines[0].qty)).toBe(1.25)
    // The API keeps qty a JSON number (not a DECIMAL string) for the FE.
    expect(res.body.data.lines[0].qty).toBe(1.25)
  })

  test('HPP uses the fraction: 0.5 × Rp4.000 = Rp2.000 per portion', async () => {
    const ing = await makeIngredient({ costPrice: 4000 })
    const product = await makeProduct({ price: 10000 })
    const res = await http('post', '/bom/add', adminToken).send({
      productId: product.id,
      lines: [{ ingredientId: ing.id, qty: 0.5, unit: 'pcs' }]
    })
    expect(res.status).toBe(201)
    const fresh = await db.product.findByPk(product.id)
    expect(Number(fresh.hppPerPorsi)).toBe(2000)
  })

  test('a sale deducts the fraction: 0.5 per portion × 3 portions', async () => {
    const ing = await makeIngredient({ stock: 100 })
    const product = await makeProduct()
    const res = await http('post', '/bom/add', adminToken).send({
      productId: product.id,
      lines: [{ ingredientId: ing.id, qty: 0.5, unit: 'pcs' }]
    })
    expect(res.status).toBe(201)
    const sale = await http('post', '/order/create', adminToken).send(
      withIdempotencyKey({
        store: store.id,
        items: [{ product: product.id, quantity: 3 }],
        paymentMethod: 'cash',
        cashierName: 'Kasir G12'
      })
    )
    expect(sale.status).toBe(201)
    expect(await stockOf(ing)).toBe(100 - 0.5 * 3) // 98.5
  })

  test.each([0, -2])('a non-positive quantity %p is still refused; nothing written', async (qty) => {
    const ing = await makeIngredient()
    const product = await makeProduct()
    const res = await http('post', '/bom/add', adminToken).send({
      productId: product.id,
      lines: [{ ingredientId: ing.id, qty, unit: 'pcs' }]
    })
    expect(res.status).toBe(400)
    expect(await bomOf(product.id)).toBeNull()
  })
})
