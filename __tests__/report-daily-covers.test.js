process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

let store = null
let token = null

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'COVERS_STORE', status: 'active' }))
  await db.user.create({
    id: 98021,
    userName: 'covers_admin',
    email: 'covers-admin@test.com',
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active',
    fullName: 'covers_admin'
  })
  token = await signSessionToken(
    { id: 98021, userName: 'covers_admin', roleType: 'admin', store: store.id },
    JWT_SECRET
  )
})

afterAll(async () => {
  await db.user.destroy({ where: { id: [98021] }, force: true })
  await db.order.destroy({ where: { store: store.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

afterEach(async () => {
  await db.order.destroy({ where: { store: store.id }, force: true })
})

const makeOrder = ({ totalQuantity, totalCovers }) =>
  db.order.create({
    orderNumber: `COV-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    store: store.id,
    status: 'paid',
    paymentStatus: 'paid',
    subTotal: 50000,
    discountAmount: 0,
    totalQuantity,
    totalPrice: 50000,
    totalCovers,
    source: 'pos',
    createdAt: new Date()
  })

const fetchDaily = async () => {
  const rangeStart = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  const rangeEnd = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
  const res = await request(app)
    .get('/report/daily')
    .set('Authorization', `Bearer ${token}`)
    .query({ startDate: rangeStart, endDate: rangeEnd })
  expect(res.status).toBe(200)
  return res.body.data
}

const sumCovers = (rows) => rows.reduce((sum, row) => sum + (row.totalCovers || 0), 0)

describe('report/daily totalCovers', () => {
  test('reports guests, not item quantity, when covers is zero', async () => {
    await makeOrder({ totalQuantity: 3, totalCovers: 0 })

    const rows = await fetchDaily()

    expect(sumCovers(rows)).toBe(0)
  })

  test('sums recorded covers across orders', async () => {
    await makeOrder({ totalQuantity: 5, totalCovers: 2 })
    await makeOrder({ totalQuantity: 4, totalCovers: 3 })

    const rows = await fetchDaily()

    expect(sumCovers(rows)).toBe(5)
  })
})
