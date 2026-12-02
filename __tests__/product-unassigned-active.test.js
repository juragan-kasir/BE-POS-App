process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// T-9 (FE audit 12-02): a product with no product_store row is a platform row
// (tenantId NULL) and shows on EVERY outlet's QR menu and cashier search. Per
// W3-y only a global (store-less) account may create such rows. A tenant
// account could still make one active by omitting `stores` on create, or by
// activating a store-less draft without sending `stores`.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const unique = (prefix) => `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

let store = null
let category = null
let admin = null
let token = null
let globalToken = null
const productIds = []
const userIds = []
const as = (t = token) => ({ Authorization: `Bearer ${t}` })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('UNA_STORE'), status: 'active' }))
  category = await db.category.create({ name: unique('UNA_CAT') })
  admin = await db.user.create({
    userName: unique('una_admin'),
    email: `${unique('una_admin')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  userIds.push(admin.id)
  token = await signSessionToken({ id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id }, JWT_SECRET)
  const platform = await db.user.create({
    userName: unique('una_platform'),
    email: `${unique('una_platform')}@test.com`,
    roleType: 'super_admin',
    userType: 'super_admin',
    store: null,
    status: 'active'
  })
  userIds.push(platform.id)
  globalToken = await signSessionToken({ id: platform.id, userName: platform.userName, roleType: 'super_admin', store: null }, JWT_SECRET)
})

afterAll(async () => {
  const named = await db.product.findAll({ where: { nameProduct: { [db.Sequelize.Op.like]: 'UNA_%' } }, paranoid: false })
  const ids = [...new Set([...productIds, ...named.map((p) => p.id)])]
  if (ids.length) {
    await db.product_store_stock.destroy({ where: { product: ids }, force: true })
    await db.product_store.destroy({ where: { product: ids }, force: true })
    await db.product.destroy({ where: { id: ids }, force: true })
  }
  await db.user.destroy({ where: { id: userIds }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

test('a tenant account cannot create an active product by omitting stores', async () => {
  const name = unique('UNA_OMIT')
  const res = await request(app)
    .post('/product/add-product')
    .set(as())
    .send({ nameProduct: name, category: category.id, price: 1000, status: 'active', isAvailable: true })
  expect(res.status).toBe(400)
  expect(res.body).toMatchObject({ code: 'PRODUCT_UNASSIGNED_NOT_SELLABLE', field: 'stores' })
  expect(await db.product.findOne({ where: { nameProduct: name } })).toBeNull()
})

test('a tenant account can still save a store-less draft', async () => {
  const name = unique('UNA_DRAFT')
  const res = await request(app)
    .post('/product/add-product')
    .set(as())
    .send({ nameProduct: name, category: category.id, price: 1000, status: 'draft' })
  expect(res.status).toBe(200)
  const saved = await db.product.findOne({ where: { nameProduct: name } })
  expect(saved.status).toBe('draft')
  productIds.push(saved.id)
})

test('a tenant account cannot activate a store-less draft without assigning stores', async () => {
  const draft = await db.product.create({ nameProduct: unique('UNA_ACT'), category: category.id, price: 1000, status: 'draft', isAvailable: true })
  productIds.push(draft.id)
  const res = await request(app).put('/product/edit-product').set(as()).send({ id: draft.id, status: 'active' })
  expect(res.status).toBe(400)
  expect(res.body.code).toBe('PRODUCT_UNASSIGNED_NOT_SELLABLE')
  await draft.reload()
  expect(draft.status).toBe('draft')

  const assigned = await request(app).put('/product/edit-product').set(as()).send({ id: draft.id, status: 'active', stores: [store.id] })
  expect(assigned.status).toBe(200)
  await draft.reload()
  expect(draft.status).toBe('active')
})

test('an assigned product edited without stores keeps working', async () => {
  const product = await db.product.create({ nameProduct: unique('UNA_OK'), category: category.id, price: 1000, status: 'active', isAvailable: true })
  productIds.push(product.id)
  await db.product_store.create({ product: product.id, store: store.id })
  const res = await request(app).put('/product/edit-product').set(as()).send({ id: product.id, price: 1500 })
  expect(res.status).toBe(200)
  await product.reload()
  expect(product.price).toBe(1500)
})

test('a global (store-less) account still creates platform products', async () => {
  const name = unique('UNA_PLATFORM')
  const res = await request(app)
    .post('/product/add-product')
    .set(as(globalToken))
    .send({ nameProduct: name, category: category.id, price: 1000, status: 'active', isAvailable: true })
  expect(res.status).toBe(200)
  const saved = await db.product.findOne({ where: { nameProduct: name } })
  expect(saved.tenantId).toBeNull()
  productIds.push(saved.id)
})
