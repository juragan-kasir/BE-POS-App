'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// GET /tax-config: the summary cards counted every tenant's rows ("total 27"
// above a list of 4). They must count the same scope as the list.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`
const tenants = []
const stores = {}
const rows = []
const users = []
const tokens = {}

const list = async (who, query = '') => {
  const res = await request(app)
    .get(`/tax-config?limit=500${query}`)
    .set('Authorization', `Bearer ${tokens[who]}`)
  expect(res.status).toBe(200)
  return res.body
}
const countBy = (data, status) => data.filter((r) => r.status === status).length

beforeAll(async () => {
  for (const tag of ['A', 'B']) {
    tenants.push(await db.tenant.create({ code: `TS${tag}_${RUN}`.slice(0, 30), name: `TS${tag}_${RUN}` }))
  }
  for (const [key, t] of [['A1', 0], ['A2', 0], ['B', 1]]) {
    stores[key] = await db.location.create({ name: `TS_${key}_${RUN}`, status: 'active', tenantId: tenants[t].id })
  }
  for (const [name, store, status] of [
    ['A1 active', stores.A1.id, 'active'],
    ['A1 inactive', stores.A1.id, 'inactive'],
    ['A2 draft', stores.A2.id, 'draft'],
    ['B active', stores.B.id, 'active'],
    ['B active 2', stores.B.id, 'active'],
    ['B draft', stores.B.id, 'draft']
  ]) {
    rows.push(await db.taxConfig.create({ name: `${name} ${RUN}`, rate: 5, type: 'other', status, store }))
  }
  const mk = async (who, roleType, store) => {
    const u = await db.user.create({
      userName: `ts_${who}_${RUN}`, email: `ts_${who}_${RUN}@test.com`, roleType, userType: 'admin', status: 'active', store
    })
    users.push(u)
    tokens[who] = await signSessionToken({ id: u.id, userName: u.userName, roleType, store }, JWT_SECRET)
    return u
  }
  const owner = await mk('owner', 'super_admin', stores.A1.id)
  await db.tenantMembership.create({ userId: owner.id, tenantId: tenants[0].id, role: 'tenant_admin', status: 'ACTIVE' })
  await mk('admin', 'admin', stores.A1.id)
  await mk('platform', 'super_admin', null)
})

afterAll(async () => {
  const userId = users.map((u) => u.id)
  await db.taxConfig.destroy({ where: { id: rows.map((r) => r.id) }, force: true })
  await db.tenantMembership.destroy({ where: { userId }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId } })
  await db.user.destroy({ where: { id: userId }, force: true })
  await db.location.destroy({ where: { id: Object.values(stores).map((s) => s.id) }, force: true })
  await db.tenant.destroy({ where: { id: tenants.map((t) => t.id) }, force: true })
})

test.each([
  ['owner, all outlets', 'owner', ''],
  ['outlet admin', 'admin', ''],
  ['platform super admin', 'platform', '']
])('%s: the cards count exactly the rows of the list', async (_, who, query) => {
  const { data, stats } = await list(who, query)
  expect(stats).toEqual({
    total: data.length,
    active: countBy(data, 'active'),
    draft: countBy(data, 'draft'),
    inactive: countBy(data, 'inactive')
  })
})

test('owner without ?store= sees both own outlets, never tenant B', async () => {
  const names = (await list('owner')).data.map((r) => r.name)
  expect(names).toEqual(expect.arrayContaining([`A1 active ${RUN}`, `A2 draft ${RUN}`]))
  expect(names.filter((n) => n.startsWith('B ') && n.endsWith(RUN))).toEqual([])
})

test('search and status narrow the list, not the cards', async () => {
  const all = await list('admin')
  const filtered = await list('admin', `&status=inactive&search=${RUN}`)
  expect(filtered.data).toHaveLength(1)
  expect(filtered.stats).toEqual(all.stats)
})
