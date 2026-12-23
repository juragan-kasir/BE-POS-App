'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// GET /platform/owners: the Console lists businesses under their owner. An
// owner's businesses stay together whatever the page size, and the totals are
// the owner's, not the page's or the filter's.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const users = []
const tenants = []
let platformToken
let adminToken
let budi
let sari

const mkUser = async (name, roleType = 'admin') => {
  const user = await db.user.create({
    userName: `own_${name}_${tag}`,
    fullName: name,
    email: `own_${name}_${tag}@test.com`,
    roleType,
    userType: 'admin',
    status: 'active'
  })
  users.push(user.id)
  return user
}

const mkTenant = async (name, ownerId, minutesAgo, outlets, extra = {}) => {
  const tenant = await db.tenant.create({
    code: `own-${name}-${tag}`,
    name: `${name} ${tag}`,
    businessType: 'fnb',
    status: 'active',
    ownerId,
    createdAt: new Date(Date.now() - minutesAgo * 60000),
    ...extra
  })
  tenants.push(tenant.id)
  for (let i = 0; i < outlets; i += 1) {
    await db.location.create({ name: `own_${name}_${i}_${tag}`, status: 'active', tenantId: tenant.id })
  }
  return tenant
}

const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const owners = (query = '', token = platformToken) =>
  request(app).get(`/platform/owners?search=${tag}${query}`).set('Authorization', `Bearer ${token}`)

const names = (item) => item.tenants.map((t) => t.name.split(' ')[0])

beforeAll(async () => {
  platformToken = await tokenFor(await mkUser('platform', 'super_admin'))
  budi = await mkUser('budi')
  sari = await mkUser('sari')
  adminToken = await tokenFor(sari)
  await mkTenant('kopi', budi.id, 1, 2)
  await mkTenant('roti', sari.id, 2, 1)
  await mkTenant('tanpaowner', null, 3, 0)
  await mkTenant('toko', budi.id, 4, 3, { businessType: 'retail' })
  await mkTenant('salon', budi.id, 5, 0, { businessType: 'salon', status: 'suspended' })
})

afterAll(async () => {
  await db.location.destroy({ where: { tenantId: tenants }, force: true })
  await db.tenant.destroy({ where: { id: tenants }, force: true })
  await db.user.destroy({ where: { id: users }, force: true })
})

test('one item per owner, newest business first, a business without owner on its own', async () => {
  const res = await owners()
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ page: 1, pageSize: 20, total: 3, tenantTotal: 5 })
  expect(res.body.items.map(names)).toEqual([['kopi', 'toko', 'salon'], ['roti'], ['tanpaowner']])
  expect(res.body.items[0]).toMatchObject({
    owner: { id: budi.id, fullName: 'budi' },
    tenantCount: 3,
    outletCount: 5
  })
  expect(res.body.items[0].tenants[1]).toMatchObject({ businessType: 'retail', outletCount: 3 })
  expect(res.body.items[2]).toMatchObject({ owner: null, tenantCount: 1, outletCount: 0 })
})

test('paging counts owners, so businesses of one owner are never split', async () => {
  const first = await owners('&page=1&pageSize=1')
  expect(first.body.items.map(names)).toEqual([['kopi', 'toko', 'salon']])
  const second = await owners('&page=2&pageSize=1')
  expect(second.body.items.map(names)).toEqual([['roti']])
  expect(second.body.total).toBe(3)
  expect((await owners('&page=9')).body.items).toEqual([])
})

test('filters narrow the businesses shown, not the totals of the owner', async () => {
  const res = await owners('&businessType=retail')
  expect(res.body).toMatchObject({ total: 1, tenantTotal: 1 })
  expect(names(res.body.items[0])).toEqual(['toko'])
  expect(res.body.items[0]).toMatchObject({ tenantCount: 3, outletCount: 5 })
  expect(names((await owners('&status=suspended')).body.items[0])).toEqual(['salon'])
})

test('a tenant account is refused', async () => {
  expect((await owners('', adminToken)).status).toBe(403)
})
