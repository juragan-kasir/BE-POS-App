'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-8 (F-CON-2): audit rows written during provisioning (tenant create +
// owner membership) must carry the platform actor's userName, never null or
// the fallback "user#<id>" shown by the Console. Real Postgres test DB.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'con8'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [], stores: [], keys: [] }
let platformUser
let platformToken

beforeAll(async () => {
  platformUser = await db.user.create({
    userName: `${P}_admin_${uniq()}`,
    email: `${P}_${uniq()}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  created.users.push(platformUser.id)
  platformToken = await signSessionToken(
    { id: platformUser.id, userName: platformUser.userName, roleType: platformUser.roleType, store: platformUser.store },
    JWT_SECRET
  )
})

afterAll(async () => {
  if (created.keys.length) {
    await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  }
  if (created.users.length) {
    await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
    await db.authorizationContextSession.destroy({ where: { userId: created.users } })
    await db.user.destroy({ where: { id: created.users }, force: true })
  }
  if (created.tenants.length) {
    await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  }
})

test('audit provisioning dan membership membawa userName aktor platform', async () => {
  const key = `${P}-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'fnb',
      tenant: { code: `${P}-${uniq()}`.toLowerCase(), name: 'CON8 Tenant', city: 'Bandung', phone: '0812', isDemo: true },
      outlet: { name: 'Outlet CON8', address: 'Jl. CON8', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
      owner: {
        fullName: 'Owner CON8',
        userName: `${P}_own_${uniq()}`,
        phone: '08132345678',
        email: `${P}_${uniq()}@test.com`,
        withOwnerPin: false
      }
    })

  expect(res.status).toBe(201)
  const tenantId = res.body.tenant.id
  created.tenants.push(tenantId)
  created.users.push(res.body.owner.id)
  created.stores.push(res.body.outlet.id)

  const rows = await db.auditLog.findAll({ where: { tenantId }, order: [['id', 'ASC']] })
  expect(rows.length).toBeGreaterThanOrEqual(2)
  expect(rows.filter((r) => r.entity === 'membership')).toHaveLength(1)
  for (const row of rows) {
    expect(row.userName).toBe(platformUser.userName)
  }

  const detail = await request(app).get(`/platform/tenants/${tenantId}`).set('Authorization', `Bearer ${platformToken}`)
  expect(detail.status).toBe(200)
  expect(detail.body.recentAudit.length).toBeGreaterThanOrEqual(2)
  for (const audit of detail.body.recentAudit) {
    expect(audit.actor).toBe(platformUser.userName)
  }
})
