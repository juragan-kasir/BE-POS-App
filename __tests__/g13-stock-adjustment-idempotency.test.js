process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// G-13 (register §2 P2): manual stock adjustments must be safe to retry.
// Both adjustment entry points (product at the POS, ingredient in inventory)
// follow the goods-receipt convention: a same-key retry with the same intent
// replays the recorded result instead of moving stock twice, and a same-key
// retry with a different intent is rejected with 409. The unique index on
// (store, idempotencyKey) serialises two concurrent same-key requests so the
// fast path alone cannot double-apply.

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const MISMATCH = 'idempotencyKey already used with a different payload'

let store = null
let category = null
let admin = null
let token = null
let product = null
let ingredient = null
let seq = 0

const key = (label) => `g13-${Date.now()}-${++seq}-${label}`
const auth = (t) => ({ Authorization: `Bearer ${t}` })

const adjustProduct = (body) =>
  request(app).post('/pos/adjust').set(auth(token)).send(body)

const adjustIngredient = (id, body) =>
  request(app).put(`/ingredient/adjust-stock/${id}`).set(auth(token)).send(body)

const productStock = async () => Number((await db.product.findByPk(product.id)).stock)
const ingredientStock = async () => Number((await db.ingredient.findByPk(ingredient.id)).stock)
const historyForKey = (k) => db.stock_history.count({ where: { idempotencyKey: k } })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'G13_STORE', status: 'active' }))
  category = await db.category.create({ name: 'G13_CATEGORY' })
  admin = await db.user.create({
    userName: `g13_admin_${Date.now()}`,
    email: `g13-admin-${Date.now()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )

  product = await db.product.create({
    nameProduct: 'G13_PRODUCT',
    category: category.id,
    price: 10000,
    stock: 10
  })
  await db.product_store.create({ product: product.id, store: store.id })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 10 })

  ingredient = await db.ingredient.create({
    store: store.id,
    name: 'G13_INGREDIENT',
    stock: 5,
    unit: 'pcs',
    baseUnit: 'pcs',
    status: 'active'
  })
})

afterAll(async () => {
  const stores = [store?.id].filter(Boolean)
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.product_store_stock.destroy({ where: { store: stores }, force: true })
  await db.product_store.destroy({ where: { store: stores }, force: true })
  await db.product.destroy({ where: { category: category.id }, force: true })
  await db.ingredient.destroy({ where: { store: stores }, force: true, paranoid: false })
  await db.user.destroy({ where: { id: admin.id }, force: true })
  await db.category.destroy({ where: { id: category.id }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

describe('G-13 — product stock adjustment idempotency', () => {
  test('same key + same payload replays the recorded adjustment', async () => {
    const k = key('product-replay')
    const before = await productStock()

    const first = await adjustProduct({ productId: product.id, qty: 3, reason: 'restock', idempotencyKey: k })
    expect(first.status).toBe(200)
    const replay = await adjustProduct({ productId: product.id, qty: 3, reason: 'restock', idempotencyKey: k })
    expect(replay.status).toBe(200)

    expect(await productStock()).toBe(before + 3)
    expect(await historyForKey(k)).toBe(1)
    expect(replay.body.data.adjustment).toMatchObject({
      oldStock: before,
      newStock: before + 3,
      qty: 3
    })
  })

  test('same key + different payload is rejected and changes nothing', async () => {
    const k = key('product-mismatch')
    const before = await productStock()

    const first = await adjustProduct({ productId: product.id, qty: 2, reason: 'restock', idempotencyKey: k })
    expect(first.status).toBe(200)
    const mismatch = await adjustProduct({ productId: product.id, qty: 5, reason: 'restock', idempotencyKey: k })

    expect(mismatch.status).toBe(409)
    expect(mismatch.body.message).toBe(MISMATCH)
    expect(await productStock()).toBe(before + 2)
    expect(await historyForKey(k)).toBe(1)
  })

  test('concurrent same-key adjustments apply exactly once', async () => {
    const k = key('product-concurrent')
    const before = await productStock()

    const [a, b] = await Promise.all([
      adjustProduct({ productId: product.id, qty: 4, reason: 'restock', idempotencyKey: k }),
      adjustProduct({ productId: product.id, qty: 4, reason: 'restock', idempotencyKey: k })
    ])

    expect([a.status, b.status]).toEqual([200, 200])
    expect(await productStock()).toBe(before + 4)
    expect(await historyForKey(k)).toBe(1)
  })
})

describe('G-13 — ingredient stock adjustment idempotency', () => {
  test('same key + same payload replays the recorded adjustment', async () => {
    const k = key('ingredient-replay')
    const before = await ingredientStock()

    const first = await adjustIngredient(ingredient.id, { type: 'add', quantity: 3, notes: 'restock', idempotencyKey: k })
    expect(first.status).toBe(200)
    const replay = await adjustIngredient(ingredient.id, { type: 'add', quantity: 3, notes: 'restock', idempotencyKey: k })
    expect(replay.status).toBe(200)

    expect(await ingredientStock()).toBe(before + 3)
    expect(await historyForKey(k)).toBe(1)
    expect(Number(replay.body.data.quantityChange)).toBe(3)
    expect(Number(replay.body.data.quantityAfter)).toBe(before + 3)
  })

  test('same key + different payload is rejected and changes nothing', async () => {
    const k = key('ingredient-mismatch')
    const before = await ingredientStock()

    const first = await adjustIngredient(ingredient.id, { type: 'add', quantity: 2, notes: 'restock', idempotencyKey: k })
    expect(first.status).toBe(200)
    const mismatch = await adjustIngredient(ingredient.id, { type: 'add', quantity: 5, notes: 'restock', idempotencyKey: k })

    expect(mismatch.status).toBe(409)
    expect(mismatch.body.message).toBe(MISMATCH)
    expect(await ingredientStock()).toBe(before + 2)
    expect(await historyForKey(k)).toBe(1)
  })

  test('concurrent same-key adjustments apply exactly once', async () => {
    const k = key('ingredient-concurrent')
    const before = await ingredientStock()

    const [a, b] = await Promise.all([
      adjustIngredient(ingredient.id, { type: 'add', quantity: 4, notes: 'restock', idempotencyKey: k }),
      adjustIngredient(ingredient.id, { type: 'add', quantity: 4, notes: 'restock', idempotencyKey: k })
    ])

    expect([a.status, b.status]).toEqual([200, 200])
    expect(await ingredientStock()).toBe(before + 4)
    expect(await historyForKey(k)).toBe(1)
  })
})
