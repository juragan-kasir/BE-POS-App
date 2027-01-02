'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// QA F-2 — concurrent tenant provisioning must never return 500.
// Before the fix, two racing requests both passed the pre-checks, one won the
// INSERT, and the losers surfaced a raw SequelizeUniqueConstraintError because
// mapUniqueError looked for a `tenant`+`code` field path while Postgres reports
// `path: 'code'` with the constraint name in err.parent.constraint. The result
// was {"201":1,"500":7} (RC-10a/RC-10c, 5/5 runs).
//
// After the fix:
// - same Idempotency-Key racing → 1×201 + 7×200 replay, one tenant
// - different keys, same tenant code → 1×201 + 7×409 TENANT_CODE_TAKEN
// - different keys, same username      → 1×201 + 7×409 USERNAME_TAKEN
// and never a 5xx.

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'qaf2'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [], stores: [], keys: [] }
let platformUser
let platformToken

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

const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const provision = (body, key) =>
  request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send(body)

const basePayload = (overrides = {}) => {
  const code = overrides.code ?? `${P}-${uniq()}`.toLowerCase()
  const userName = overrides.userName ?? `${P}_own_${uniq()}`
  const email = overrides.email ?? `${P}_${uniq()}@test.com`
  return {
    businessType: 'fnb',
    tenant: { code, name: 'QA F2 Tenant', city: 'Bandung', phone: '0812', isDemo: false },
    outlet: { name: 'Outlet QA F2', address: 'Jl. F2', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
    owner: { fullName: 'Owner QA F2', userName, phone: '08132345678', email, withOwnerPin: false }
  }
}

const track = (res) => {
  if (res.body?.tenant?.id) {
    created.tenants.push(res.body.tenant.id)
    created.users.push(res.body.owner.id)
    created.stores.push(res.body.outlet.id)
  }
}

const statusCounts = (results) => {
  const counts = {}
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1
  return counts
}

beforeAll(async () => {
  platformUser = await mkUser('super_admin', null)
  platformToken = await tokenFor(platformUser)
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

describe('QA F-2 — concurrent provisioning maps unique violations, no 5xx', () => {
  test('8 parallel requests with the SAME key replay 200 after one 201', async () => {
    const body = basePayload()
    const key = `${P}-samekey-${uniq()}`
    created.keys.push(key)

    const results = await Promise.all(Array.from({ length: 8 }, () => provision(body, key)))
    results.forEach(track)

    const counts = statusCounts(results)
    expect(counts[500]).toBeUndefined()
    expect(counts[201]).toBe(1)
    expect(counts[200]).toBe(7)

    // The seven replays must not leak the one-time credentials.
    for (const res of results.filter((r) => r.status === 200)) {
      expect(res.body.credentials).toBeUndefined()
      expect(res.body.credentialsShown).toBe(true)
    }

    const winners = results.filter((r) => r.status === 201)
    expect(await db.tenant.count({ where: { code: body.tenant.code }, paranoid: false })).toBe(1)
    expect(await db.tenantMembership.count({ where: { tenantId: winners[0].body.tenant.id } })).toBe(1)
  })

  test('8 parallel requests with DIFFERENT keys but the same tenant code → 7×409 TENANT_CODE_TAKEN', async () => {
    const code = `${P}-codeclash-${uniq()}`.toLowerCase()
    const body = basePayload({ code })

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const key = `${P}-code-${uniq()}-${i}`
        created.keys.push(key)
        return provision(basePayload({ code, userName: `${P}_clash_${uniq()}`, email: `${P}_c${uniq()}@test.com` }), key)
      })
    )
    results.forEach(track)

    const counts = statusCounts(results)
    expect(counts[500]).toBeUndefined()
    expect(counts[201]).toBe(1)
    expect(counts[409]).toBe(7)
    for (const res of results.filter((r) => r.status === 409)) {
      expect(res.body.code).toBe('TENANT_CODE_TAKEN')
    }
    expect(await db.tenant.count({ where: { code }, paranoid: false })).toBe(1)
    expect(body.tenant.code).toBe(code)
  })

  test('8 parallel requests with DIFFERENT keys but the same username → 7×409 USERNAME_TAKEN', async () => {
    const userName = `${P}_sameuser_${uniq()}`

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const key = `${P}-user-${uniq()}-${i}`
        created.keys.push(key)
        return provision(
          basePayload({ userName, email: `${P}_u${i}_${uniq()}@test.com` }),
          key
        )
      })
    )
    results.forEach(track)

    const counts = statusCounts(results)
    expect(counts[500]).toBeUndefined()
    expect(counts[201]).toBe(1)
    expect(counts[409]).toBe(7)
    for (const res of results.filter((r) => r.status === 409)) {
      expect(res.body.code).toBe('USERNAME_TAKEN')
    }
    expect(await db.user.count({ where: { userName }, paranoid: false })).toBe(1)
  })
})
