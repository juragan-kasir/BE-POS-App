process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'
process.env.JWT_SECRET_KEY = process.env.JWT_SECRET_KEY || 'test-secret-key-for-g15'

// G-15: a suspended (or soft-deleted) tenant authorizes nothing — including
// through the legacy routes that only run `authorization` and never resolve a
// canonical tenant context. The account's tenant bindings are read from
// persisted state (home store tenant + tenant memberships); an account bound
// only to non-active tenants is denied. Platform actors stay exempt so they
// can reactivate a suspended tenant.
//
// TDD RED on the pre-fix code: suspended/deleted tenants still authenticate
// because `authenticateCredential` only looked at the account row.
const request = require('supertest')
const app = require('../api/index')
const db = require('../db/models')
const { authenticateCredential } = require('../utils/authorization')
const { createAuthenticatedTestSession } = require('../test-helpers/authSession')

const P = `G15_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
const ADMIN_ROUTE = '/best-selling/get-chart-by-year' // authorization + requireRole('super_admin','admin')
const bearer = (token) => ({ Authorization: `Bearer ${token}` })

const userIds = []
const tenantIds = []
const locationIds = []

const mkTenant = async (code, status) => {
  const t = await db.tenant.create({ code: `${P}_${code}`, name: `${P} ${code}`, status })
  tenantIds.push(t.id)
  return t
}

const mkStore = async (name, tenantId) => {
  const s = await db.location.create({ name: `${P}_${name}`, status: 'active', tenantId })
  locationIds.push(s.id)
  return s
}

const auth = async (key, attrs) => {
  const out = await createAuthenticatedTestSession(
    {
      userName: `${P}_${key}`.toLowerCase(),
      email: `${P}_${key}@test.com`.toLowerCase(),
      password: 'Rahasia123!',
      fullName: key,
      userType: 'user',
      roleType: 'admin',
      status: 'active',
      ...attrs
    }
  )
  userIds.push(out.user.id)
  return out
}

let activeTenant
let suspendedTenant
let deletedTenant
let activeStore
let suspendedStore
let deletedStore
let noTenantStore

beforeAll(async () => {
  activeTenant = await mkTenant('ACTIVE', 'active')
  suspendedTenant = await mkTenant('SUSPENDED', 'suspended')
  deletedTenant = await mkTenant('DELETED', 'active')
  activeStore = await mkStore('STORE_ACTIVE', activeTenant.id)
  suspendedStore = await mkStore('STORE_SUSPENDED', suspendedTenant.id)
  deletedStore = await mkStore('STORE_DELETED', deletedTenant.id)
  noTenantStore = await mkStore('STORE_NOTENANT', null)
  await deletedTenant.destroy() // soft-delete after its store exists
})

afterAll(async () => {
  if (userIds.length) {
    await db.authorizationContextSession.destroy({ where: { userId: userIds }, force: true }).catch(() => {})
    await db.tenantMembership.destroy({ where: { userId: userIds }, force: true }).catch(() => {})
    await db.storeAssignment.destroy({ where: { userId: userIds }, force: true }).catch(() => {})
    await db.user.destroy({ where: { id: userIds }, force: true }).catch(() => {})
  }
  if (locationIds.length) {
    await db.location.destroy({ where: { id: locationIds }, force: true }).catch(() => {})
  }
  if (tenantIds.length) {
    await db.tenant.destroy({ where: { id: tenantIds }, force: true, paranoid: false }).catch(() => {})
  }
})

describe('G-15 authenticateCredential — tenant lifecycle', () => {
  test('active tenant → credential accepted', async () => {
    const { token } = await auth('active', { store: activeStore.id })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(true)
  })

  test('suspended tenant (home store) → 403', async () => {
    const { token } = await auth('suspended', { store: suspendedStore.id })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(false)
    expect(result.status).toBe(403)
    expect(result.body.message).toBe('Akses Ditolak - Anda tidak memiliki izin')
  })

  test('soft-deleted tenant (home store) → 403', async () => {
    const { token } = await auth('deleted', { store: deletedStore.id })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(false)
    expect(result.status).toBe(403)
  })

  test('ACTIVE membership on a suspended tenant, no store → 403', async () => {
    const { user, token } = await auth('owner_suspended', { store: null })
    await db.tenantMembership.create({
      userId: user.id,
      tenantId: suspendedTenant.id,
      role: 'tenant_admin',
      status: 'ACTIVE'
    })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(false)
    expect(result.status).toBe(403)
  })

  test('one active membership keeps the credential valid despite a suspended one', async () => {
    const { user, token } = await auth('multi', { store: activeStore.id })
    await db.tenantMembership.create({
      userId: user.id,
      tenantId: activeTenant.id,
      role: 'tenant_admin',
      status: 'ACTIVE'
    })
    await db.tenantMembership.create({
      userId: user.id,
      tenantId: suspendedTenant.id,
      role: 'admin',
      status: 'ACTIVE'
    })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(true)
  })

  test('legacy store without a tenant stays valid', async () => {
    const { token } = await auth('no_tenant', { store: noTenantStore.id })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(true)
  })

  test('global super admin stays valid (platform can reactivate a tenant)', async () => {
    const { token } = await auth('global_super', { store: null, roleType: 'super_admin' })
    const result = await authenticateCredential(token)
    expect(result.ok).toBe(true)
  })
})

describe('G-15 authorization middleware — every legacy route', () => {
  test('active tenant reaches the route', async () => {
    const { token } = await auth('http_active', { store: activeStore.id })
    const res = await request(app).get(ADMIN_ROUTE).set(bearer(token))
    expect(res.status).not.toBe(403)
  })

  test('suspended tenant is rejected before the handler', async () => {
    const { token } = await auth('http_suspended', { store: suspendedStore.id })
    const res = await request(app).get(ADMIN_ROUTE).set(bearer(token))
    expect(res.status).toBe(403)
    expect(res.body.message).toBe('Akses Ditolak - Anda tidak memiliki izin')
  })
})
