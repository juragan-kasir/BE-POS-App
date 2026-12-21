'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// VC-01 G4: GET /platform/tenants — platform tenant list with search,
// businessType/status/isDemo filters, paging, and a TenantSummary that carries
// outletCount, ownerCount, the owner and lastActivityAt (latest commerce order
// across the tenant's vertical order tables).
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'g4'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [], stores: [], orders: [] }
let platformToken
let ownerA
let ownerB
let tenantA
let tenantB
let tenantC
let outletA1
let orderA
let shared

const mkUser = async ({ roleType = 'admin', fullName = null } = {}) => {
  const user = await db.user.create({
    userName: `${P}_${uniq()}`,
    fullName,
    email: `${P}_${uniq()}@test.com`,
    roleType,
    userType: 'admin',
    status: 'active'
  })
  created.users.push(user.id)
  return user
}

const tokenFor = async (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const api = (query, token = platformToken) =>
  request(app).get(`/platform/tenants?${query}`).set('Authorization', `Bearer ${token}`)

beforeAll(async () => {
  platformToken = await tokenFor(await mkUser({ roleType: 'super_admin' }))
  ownerA = await mkUser({ fullName: 'Owner Alpha' })
  ownerB = await mkUser({ fullName: 'Owner Beta' })
  const cashier = await mkUser({ roleType: 'kasir' })
  shared = uniq()

  tenantA = await db.tenant.create({
    code: `${P}-alpha-${shared}`,
    name: `Alpha ${shared}`,
    businessType: 'fnb',
    status: 'active',
    isDemo: false,
    ownerId: ownerA.id
  })
  tenantB = await db.tenant.create({
    code: `${P}-beta-${shared}`,
    name: `Beta ${shared}`,
    businessType: 'retail',
    status: 'suspended',
    isDemo: true,
    ownerId: ownerB.id
  })
  tenantC = await db.tenant.create({
    code: `${P}-gamma-${shared}`,
    name: `Gamma ${shared}`,
    businessType: 'salon',
    status: 'active',
    isDemo: false,
    ownerId: null
  })
  created.tenants.push(tenantA.id, tenantB.id, tenantC.id)

  outletA1 = await db.location.create({ name: `G4_A1_${shared}`, status: 'active', tenantId: tenantA.id })
  const outletA2 = await db.location.create({ name: `G4_A2_${shared}`, status: 'active', tenantId: tenantA.id })
  const outletB1 = await db.location.create({ name: `G4_B1_${shared}`, status: 'active', tenantId: tenantB.id })
  created.stores.push(outletA1.id, outletA2.id, outletB1.id)

  await db.tenantMembership.create({ userId: ownerA.id, tenantId: tenantA.id, role: 'tenant_admin', status: 'ACTIVE' })
  await db.tenantMembership.create({ userId: cashier.id, tenantId: tenantA.id, role: 'cashier', status: 'ACTIVE' })
  await db.tenantMembership.create({ userId: ownerB.id, tenantId: tenantB.id, role: 'tenant_admin', status: 'ACTIVE' })

  orderA = await db.order.create({
    orderNumber: `${P}-${shared}-1`,
    store: outletA1.id,
    tenantId: tenantA.id,
    status: 'paid',
    paymentStatus: 'paid',
    createdAt: new Date(Date.now() - 60 * 60 * 1000)
  })
  created.orders.push(orderA.id)
})

afterAll(async () => {
  const tids = created.tenants
  if (tids.length) {
    await db.order.destroy({ where: { tenantId: tids }, force: true })
    await db.tenantMembership.destroy({ where: { tenantId: tids }, force: true })
    await db.location.destroy({ where: { tenantId: tids }, force: true })
    await db.tenant.destroy({ where: { id: tids }, force: true })
  }
  if (created.users.length) await db.user.destroy({ where: { id: created.users }, force: true })
})

test('returns the exact TenantSummary shape with owner, counts and last activity', async () => {
  const res = await api(`search=${encodeURIComponent(tenantA.code)}`)
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ page: 1, pageSize: 20, total: 1 })
  const item = res.body.items[0]
  expect(Object.keys(item).sort()).toEqual([
    'businessType',
    'code',
    'createdAt',
    'demoExpired',
    'demoExpiresAt',
    'id',
    'isDemo',
    'lastActivityAt',
    'modulesCustomized',
    'name',
    'outletCount',
    'owner',
    'ownerCount',
    'plan',
    'status'
  ])
  expect(item).toMatchObject({
    id: tenantA.id,
    code: tenantA.code,
    name: tenantA.name,
    businessType: 'fnb',
    status: 'active',
    isDemo: false,
    demoExpiresAt: null,
    demoExpired: false,
    plan: null,
    modulesCustomized: false,
    outletCount: 2,
    ownerCount: 1,
    owner: { id: ownerA.id, fullName: 'Owner Alpha', userName: ownerA.userName }
  })
  expect(item.createdAt).toBe(tenantA.createdAt.toISOString())
  expect(item.lastActivityAt).toBe(orderA.createdAt.toISOString())
})

test('reports a tenant without owner, outlets or orders as empty values', async () => {
  const res = await api(`search=${encodeURIComponent(tenantC.code)}`)
  expect(res.status).toBe(200)
  const item = res.body.items[0]
  expect(item).toMatchObject({ owner: null, outletCount: 0, ownerCount: 0, lastActivityAt: null })
})

test('filters by businessType', async () => {
  const res = await api(`businessType=retail&search=${encodeURIComponent(shared)}`)
  expect(res.status).toBe(200)
  expect(res.body.items.map((t) => t.id)).toEqual([tenantB.id])
})

test('filters by status (active / suspended / all)', async () => {
  const search = encodeURIComponent(shared)

  const active = await api(`status=active&search=${search}`)
  expect(active.body.items.map((t) => t.id).sort()).toEqual([tenantA.id, tenantC.id].sort())

  const suspended = await api(`status=suspended&search=${search}`)
  expect(suspended.body.items.map((t) => t.id)).toEqual([tenantB.id])

  const all = await api(`status=all&search=${search}`)
  expect(all.body.items.map((t) => t.id).sort()).toEqual([tenantA.id, tenantB.id, tenantC.id].sort())
})

test('filters by isDemo', async () => {
  const res = await api(`isDemo=true&search=${encodeURIComponent(shared)}`)
  expect(res.body.items.map((t) => t.id)).toEqual([tenantB.id])
})

test('search also matches the owner user name', async () => {
  const res = await api(`search=${encodeURIComponent(ownerA.userName)}`)
  expect(res.body.items.map((t) => t.id)).toEqual([tenantA.id])
})

test('paginates and keeps the total across pages', async () => {
  const search = encodeURIComponent(shared)
  const page1 = await api(`page=1&pageSize=2&search=${search}`)
  expect(page1.body).toMatchObject({ page: 1, pageSize: 2, total: 3 })
  expect(page1.body.items).toHaveLength(2)

  const page2 = await api(`page=2&pageSize=2&search=${search}`)
  expect(page2.body).toMatchObject({ page: 2, pageSize: 2, total: 3 })
  expect(page2.body.items).toHaveLength(1)

  const ids = [...page1.body.items, ...page2.body.items].map((t) => t.id).sort()
  expect(ids).toEqual([tenantA.id, tenantB.id, tenantC.id].sort())
})
