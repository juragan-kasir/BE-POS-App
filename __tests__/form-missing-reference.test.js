process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

// A form pointing at a row that no longer exists answered 500, and a purchase
// order was even left behind without its items.
const MARK = `fmr${Date.now().toString(36)}`
const GONE = 2147483000
let tenant, store, user, token
const post = (url, body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send({ store: store.id, ...body })

beforeAll(async () => {
  tenant = await db.tenant.create({ code: MARK, name: MARK, status: 'active' })
  store = await db.location.create({ name: MARK, status: 'active', tenantId: tenant.id })
  user = await db.user.create({ userName: MARK, email: `${MARK}@test.com`, password: 'Rahasia123!', fullName: MARK, roleType: 'super_admin', userType: 'admin', status: 'active', store: store.id })
  token = await signSessionToken({ id: user.id, roleType: 'super_admin', store: store.id }, process.env.JWT_SECRET_KEY || 'secret-key-user')
})
afterAll(async () => {
  await db.user.destroy({ where: { id: user.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
  await db.tenant.destroy({ where: { id: tenant.id }, force: true })
  await db.sequelize.close()
})

test.each([
  ['purchase order', '/purchase-order/create', { status: 'draft', items: [{ ingredient: GONE, quantity: 1, price: 1000 }] }, 'purchase_order'],
  ['goods request', '/goods-request/create', { items: [{ ingredient: GONE, qty: 1 }] }, 'goodsRequest'],
  ['expense', '/expense/add', { categoryId: GONE, amount: 1000, paymentMethod: 'bank', status: 'approved' }, 'expense'],
  ['product', '/product/add-product', { nameProduct: `${MARK} p`, price: 1000, costPrice: 1, category: GONE, stores: [], status: 'active' }, null]
])('%s with a missing row: 400 and nothing saved', async (_n, url, body, model) => {
  const res = await post(url, body.stores ? { ...body, stores: [store.id] } : body)
  expect([res.status, res.body.code]).toEqual([400, 'REFERENCE_NOT_FOUND'])
  if (model) expect(await db[model].count({ where: { store: store.id } })).toBe(0)
})

test.each(['regencies', 'districts', 'villages', 'postal-codes'])('GET /regions/%s without its parent: 400', async (level) => {
  const res = await request(app).get(`/regions/${level}`).set('Authorization', `Bearer ${token}`)
  expect([res.status, res.body.code]).toEqual([400, 'PARENT_REQUIRED'])
})
