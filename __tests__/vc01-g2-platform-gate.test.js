'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// VC-01 G2: the /platform/* namespace is fail-closed behind one router-level
// gate (authorization → authorizationContextMiddleware → requirePlatformAdmin),
// so every current and future platform route rejects a non-platform identity
// with 403 PLATFORM_ONLY (401 when anonymous). The sweep reads the route file
// so a newly added route is covered without editing this test.
const fs = require('fs')
const path = require('path')
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'g2'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [], stores: [] }
let homeTenant
let homeStore
let platformToken
const nonPlatform = []

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `${P}_u_${uniq()}`,
    email: `${P}_${uniq()}@test.com`,
    roleType,
    userType: 'admin',
    store,
    status: 'active'
  })
  created.users.push(user.id)
  return user
}

const tokenFor = async (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

// Routes are discovered from the source: mount each relative path under
// /platform so the sweep keeps covering routes added by later gaps (G3/G4/G6).
const ROUTES = (() => {
  const src = fs.readFileSync(path.join(__dirname, '../api/routes/platform.js'), 'utf8')
  const re = /router\.(get|post|put|patch|delete)\(\s*'([^']+)'/g
  const out = []
  let m
  while ((m = re.exec(src))) out.push({ method: m[1], path: `/platform${m[2]}` })
  return out
})()

const call = (method, routePath, token) => {
  let req = request(app)[method](routePath)
  if (token) req = req.set('Authorization', `Bearer ${token}`)
  if (method !== 'get') req = req.send({})
  return req
}

beforeAll(async () => {
  homeTenant = await db.tenant.create({ code: `${P}-home-${uniq()}`, name: 'G2 Home' })
  created.tenants.push(homeTenant.id)
  homeStore = await db.location.create({ name: `G2_STORE_${uniq()}`, status: 'draft', tenantId: homeTenant.id })
  created.stores.push(homeStore.id)

  platformToken = await tokenFor(await mkUser('super_admin', null))
  // user.roleType enum is super_admin|admin|kasir|user; "owner" is a tenant
  // membership, not a roleType, so the tenant-owner case is the tenant admin.
  for (const role of ['admin', 'kasir', 'user']) {
    nonPlatform.push({ role, token: await tokenFor(await mkUser(role, homeStore.id)) })
  }
  nonPlatform.push({ role: 'store-bound super_admin', token: await tokenFor(await mkUser('super_admin', homeStore.id)) })
})

afterAll(async () => {
  if (created.users.length) await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.stores.length) await db.location.destroy({ where: { id: created.stores }, force: true })
  if (created.tenants.length) await db.tenant.destroy({ where: { id: created.tenants }, force: true })
})

test('the platform router mounts one router-level gate before any route', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/routes/platform.js'), 'utf8')
  const gate = src.search(/router\.use\(\s*authorization\s*,\s*authorizationContextMiddleware\s*,\s*requirePlatformAdmin\s*\)/)
  expect(gate).toBeGreaterThanOrEqual(0)
  const firstRoute = src.search(/router\.(get|post|put|patch|delete)\(/)
  expect(firstRoute).toBeGreaterThan(gate)
})

test('the sweep discovers at least one platform route', () => {
  expect(ROUTES.length).toBeGreaterThan(0)
})

test.each(ROUTES)('$method $path rejects an anonymous caller with 401', async ({ method, path: rp }) => {
  const res = await call(method, rp)
  expect(res.status).toBe(401)
})

test.each(ROUTES)('$method $path rejects every non-platform identity with 403 PLATFORM_ONLY', async ({ method, path: rp }) => {
  for (const { role, token } of nonPlatform) {
    const res = await call(method, rp, token)
    expect({ role, status: res.status, code: res.body?.code }).toEqual({ role, status: 403, code: 'PLATFORM_ONLY' })
  }
})

test.each(ROUTES)('$method $path lets a platform admin through the gate', async ({ method, path: rp }) => {
  const res = await call(method, rp, platformToken)
  expect(res.status).not.toBe(401)
  expect(res.body?.code).not.toBe('PLATFORM_ONLY')
})
