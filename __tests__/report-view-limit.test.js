process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

test('an owner can page through reports on screen, while file exports stay limited', async () => {
  const store = await db.location.create(
    await withTestTenant({ name: `RPT_LIMIT_${Date.now()}`, status: 'active' })
  )
  const user = await db.user.create({
    userName: `rpt_limit_${Date.now()}`,
    email: `rpt_limit_${Date.now()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  const token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  const get = (path) =>
    request(app)
      .get(path)
      .query({ store: store.id, startDate: '2026-12-01', endDate: '2026-12-01', format: 'csv' })
      .set('Authorization', `Bearer ${token}`)
  const statuses = async (path, times) => {
    const seen = []
    for (let i = 0; i < times; i++) seen.push((await get(path)).status)
    return seen
  }

  expect(new Set(await statuses('/report/data/daily', 30))).toEqual(new Set([200]))
  const exports_ = await statuses('/report/export/daily', 21)
  expect(exports_.slice(0, 20)).not.toContain(429)
  expect(exports_[20]).toBe(429)
}, 60000)
