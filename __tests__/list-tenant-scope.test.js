process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// An owner is a store-bound "super_admin". Lists that only looked at the role
// showed that owner the rows of every business when no ?store was named
// ("Semua toko"): queue guests, drivers with their phone number, delivery
// orders and supplier scores. Found by the Playwright neighbour tests
// (POS-APP qa/e2e aturan-isolasi, 2026-12-29).
const MARK = `lts${Date.now().toString(36)}`
const DAY = 86400000
const A = {}
const B = {}
const get = (who, url) => request(app).get(url).set('Authorization', `Bearer ${who.token}`)

const business = async (key) => {
  const tenant = await db.tenant.create({ code: `${MARK}-${key}`, name: `${MARK} ${key}`, status: 'active' })
  const mk = (n) => db.location.create({ name: `${MARK} ${key} ${n}`, status: 'active', tenantId: tenant.id })
  const store = await mk('pusat')
  const branch = await mk('cabang')
  const name = `${MARK}_${key}`
  const user = await db.user.create({
    userName: name, email: `${name}@test.com`, password: 'Rahasia123!', fullName: name,
    roleType: 'super_admin', userType: 'admin', status: 'active', store: store.id
  })
  const token = await signSessionToken({ id: user.id, roleType: 'super_admin', store: store.id }, JWT_SECRET)
  const supplier = await db.supplier.create({ name: `${name} supplier`, store: [store.id], status: 'active' })
  const day = new Date().toISOString().slice(0, 10)
  const rows = []
  for (const s of [store, branch]) {
    rows.push(
      await db.queue.create({ store: [s.id], storeId: s.id, businessDate: day, queueNumber: `Q-${s.id}`, customerName: `${name} tamu ${s.id}`, partySize: 2, status: 'waiting' }),
      await db.driver.create({ store: [s.id], name: `${name} kurir ${s.id}`, phone: '0812', status: 'active' }),
      await db.delivery_order.create({ store: s.id, orderNumber: `${name}-${s.id}`, customerName: `${name} kirim`, deliveryAddress: 'Jl. A', status: 'pending' }),
      await db.supplier_score.create({ store: [s.id], supplierId: supplier.id, period: 'all_time', overallScore: 99 })
    )
  }
  const promo = (status, from, to) => db.promo_campaign.create({
    tenantId: tenant.id, store: null, name: `${name} ${status}`, type: 'manual', status, autoActivate: true,
    startDate: new Date(Date.now() + from * DAY), endDate: new Date(Date.now() + to * DAY)
  })
  const draft = await promo('draft', -1, 1)
  const ended = await promo('active', -3, -2)
  const usage = await db.promo_usage.create({ store: [store.id], campaignId: draft.id, discountApplied: 1000 })
  return { tenant, store, branch, user, token, supplier, rows, draft, ended, usage, name }
}

beforeAll(async () => {
  Object.assign(A, await business('a'))
  Object.assign(B, await business('b'))
})
afterAll(async () => {
  for (const x of [A, B]) {
    if (!x.tenant) continue
    for (const row of [x.usage, x.draft, x.ended, ...x.rows, x.supplier]) await row.destroy({ force: true })
    await db.user.destroy({ where: { id: x.user.id }, force: true })
    await db.location.destroy({ where: { tenantId: x.tenant.id }, force: true })
    await db.tenant.destroy({ where: { id: x.tenant.id }, force: true })
  }
  await db.sequelize.close()
})

describe.each([
  ['/queue', 'queue guests'],
  ['/delivery/drivers', 'drivers'],
  ['/delivery/orders', 'delivery orders'],
  ['/supplier-performance/scores', 'supplier scores'],
  ['/supplier-performance/scores/top', 'top suppliers']
])('GET %s', (url) => {
  const q = (extra = '') => `${url}?limit=500${extra}`
  it('without a store shows both outlets of the own business, nothing of another', async () => {
    const res = await get(A, q())
    expect(res.status).toBe(200)
    const body = JSON.stringify(res.body)
    expect(body).toContain(A.name)
    expect(body).not.toContain(B.name)
    expect(res.body.data.filter((r) => JSON.stringify(r).includes(A.name))).toHaveLength(2)
  })
  it('with a store shows that outlet only', async () => {
    const res = await get(A, q(`&store=${A.branch.id}`))
    expect(res.status).toBe(200)
    expect(res.body.data.filter((r) => JSON.stringify(r).includes(A.name))).toHaveLength(1)
  })
  it('refuses the outlet of another business', async () => {
    const res = await get(A, q(`&store=${B.store.id}`))
    expect(JSON.stringify(res.body)).not.toContain(B.name)
  })
})

it('totals count the own business only', async () => {
  const queue = await get(A, '/queue/stats')
  expect(queue.body.data.waitingNow).toBe(2)
  const delivery = await get(A, '/delivery/stats')
  expect(delivery.body.data.total).toBe(2)
  const promo = await get(A, '/promo/campaigns/stats')
  expect(promo.body.data).toMatchObject({ totalUsage: 1, totalDiscountGiven: 1000 })
})

it('auto-activate changes the campaigns of the own business only', async () => {
  const res = await request(app).post('/promo/auto-activate').set('Authorization', `Bearer ${A.token}`).send({ store: A.store.id })
  expect(res.status).toBe(200)
  const status = async (row) => (await row.reload()).status
  expect([await status(A.draft), await status(A.ended)]).toEqual(['active', 'expired'])
  expect([await status(B.draft), await status(B.ended)]).toEqual(['draft', 'active'])
})

it('an owner cannot replace the printer connection the whole server shares', async () => {
  const res = await request(app).post('/thermal-printer/configure').set('Authorization', `Bearer ${A.token}`).send({ type: 'network', ipAddress: '127.0.0.1', port: 9 })
  expect(res.status).toBe(403)
  expect(res.body.code).toBe('PLATFORM_ONLY')
})
