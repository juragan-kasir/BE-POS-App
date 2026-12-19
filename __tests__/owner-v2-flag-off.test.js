'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'
delete process.env.AUTHZ_OWNER_V2

// AUTHZ_OWNER_V2 OFF (the production default until the backfill): the owner
// hierarchy is inert — no onboarding endpoint, no onboarding prompt, the new
// vocabulary authorizes nothing. Every legacy suite runs in this mode
// unchanged. Exception (2026-12-19, platform team): an ACTIVE platform_admin
// grant is a vendor account grant, independent of the owner hierarchy, so it
// makes the account a platform admin with the LEGACY platform baseline (the
// same one the global super_admin gets) — never the V2 vocabulary.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { resolveAuthorizationContext, ROLE_BASELINE_PERMISSIONS } = require('../utils/authContext')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [] }
let tenant
let owner
let fresh
let vendor
let revoked

const mkUser = async (attrs = {}) => {
  const u = await db.user.create({ userName: `ov2off_${uniq()}`, email: `ov2off_${uniq()}@test.com`, status: 'active', roleType: 'user', ...attrs })
  created.users.push(u.id)
  return u
}
const tokenFor = (user) => signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType }, JWT_SECRET)

beforeAll(async () => {
  tenant = await db.tenant.create({ code: `ov2off-${uniq()}`, name: 'OV2 OFF', status: 'active' })
  created.tenants.push(tenant.id)
  owner = await mkUser()
  await db.tenantMembership.create({ userId: owner.id, tenantId: tenant.id, role: 'owner', status: 'ACTIVE' })
  fresh = await mkUser()
  vendor = await mkUser()
  await db.platformAdmin.create({ userId: vendor.id, status: 'ACTIVE' })
  revoked = await mkUser()
  await db.platformAdmin.create({ userId: revoked.id, status: 'REVOKED' })
})

afterAll(async () => {
  await db.platformAdmin.destroy({ where: { userId: created.users }, force: true })
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

test('POST /onboarding/tenants does not exist', async () => {
  const res = await request(app)
    .post('/onboarding/tenants')
    .set('Authorization', `Bearer ${await tokenFor(fresh)}`)
    .send({ code: `ov2off-${uniq()}`, name: 'X' })
  expect(res.status).toBe(404)
})

test('/auth/context never asks to onboard', async () => {
  const res = await request(app).get('/auth/context').set('Authorization', `Bearer ${await tokenFor(fresh)}`)
  expect(res.status).toBe(200)
  expect(res.body.data.context.onboardingRequired).toBe(false)
})

test('an owner membership authorizes nothing', async () => {
  const ownerCtx = await resolveAuthorizationContext(db, { userId: owner.id })
  expect(ownerCtx.effectiveTenantIds).toEqual([])
  expect(ownerCtx.permissions).toEqual([])
})

test('an ACTIVE platform_admin grant makes a platform admin with the legacy baseline', async () => {
  const vendorCtx = await resolveAuthorizationContext(db, { userId: vendor.id })
  expect(vendorCtx.isPlatformAdmin).toBe(true)
  expect(vendorCtx.activeTenantId).toBeNull()
  expect(vendorCtx.activeRole).toBe('platform_admin')
  expect(vendorCtx.permissions).toEqual(ROLE_BASELINE_PERMISSIONS.platform_admin)
  expect(vendorCtx.permissions).not.toContain('pos.sell')
  expect(vendorCtx.permissions).not.toContain('tenant.create')
})

test('a REVOKED grant authorizes nothing', async () => {
  const ctx = await resolveAuthorizationContext(db, { userId: revoked.id })
  expect(ctx.isPlatformAdmin).toBe(false)
  expect(ctx.permissions).toEqual([])
})

test('a grant holder reaches the platform console (/platform/*)', async () => {
  const res = await request(app).get('/platform/tenants').set('Authorization', `Bearer ${await tokenFor(vendor)}`)
  expect(res.status).toBe(200)
  const denied = await request(app).get('/platform/tenants').set('Authorization', `Bearer ${await tokenFor(revoked)}`)
  expect(denied.status).toBe(403)
})

test('outlet creation keeps the legacy gate', async () => {
  const res = await request(app)
    .post('/location/add-new-location')
    .set('Authorization', `Bearer ${await tokenFor(owner)}`)
    .send({ name: `OV2OFF_${uniq()}`, status: 'active' })
  expect(res.status).toBe(403)
})
