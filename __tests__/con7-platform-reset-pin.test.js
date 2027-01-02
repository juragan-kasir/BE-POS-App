'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-7: POST /platform/tenants/:id/owner/reset-pin — { outletId, reason }.
// Laundry/salon outlets only; new 6-digit PIN hashed through the shared owner
// PIN service (failure/lock counters cleared), returned once (no-store),
// audited as reset_pin with no PIN or hash.
const request = require('supertest')
const bcrypt = require('bcrypt')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Owner lupa PIN outlet'

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `con7_${uniq()}`,
    email: `con7_${uniq()}@test.com`,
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

let platformUser
let platformToken

beforeEach(async () => {
  platformUser = await mkUser('super_admin', null)
  platformToken = await tokenFor(platformUser)
})

afterAll(async () => {
  if (created.keys.length) {
    await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  }
  if (created.tenants.length) {
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  }
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.tenants.length) await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
  if (created.tenants.length) await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

const provision = async (businessType = 'laundry', withOwnerPin = false) => {
  const key = `con7-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType,
      tenant: { code: `con7-${uniq()}`.toLowerCase(), name: 'Usaha CON7' },
      outlet: {
        name: 'Outlet CON7',
        address: 'Jl. CON7',
        timezone: 'Asia/Jakarta',
        openTime: '08:00',
        closeTime: '22:00',
        ...(businessType === 'laundry' ? { laundry: { serviceModel: 'pickup' } } : {}),
        ...(businessType === 'salon' ? { salon: { salonProfile: 'salon' } } : {})
      },
      owner: {
        fullName: 'Owner CON7',
        userName: `con7_own_${uniq()}`,
        phone: '08132345678',
        withOwnerPin
      }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return res.body
}

const as = (method, path, token = platformToken) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`)

const resetPin = (tenantId, outletId, extra = {}, token = platformToken) =>
  as('post', `/platform/tenants/${tenantId}/owner/reset-pin`, token).send({ outletId, reason: REASON, ...extra })

test('reset PIN laundry: 6 digit, hash baru, hitungan gagal/lock dibersihkan, PIN lama mati, audit', async () => {
  const p = await provision('laundry', true)
  const oldPin = p.credentials.ownerPin
  expect(oldPin).toMatch(/^\d{6}$/)

  const before = await db.location.findByPk(p.outlet.id)
  const rawBefore = before.getDataValue('laundrySettings')
  await before.update({
    laundrySettings: {
      ...rawBefore,
      ownerPinFailures: 4,
      ownerPinLockedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString()
    }
  })

  // Console mengirim outletId sebagai string (contract Id).
  const res = await resetPin(p.tenant.id, String(p.outlet.id))
  expect(res.status).toBe(200)
  expect(res.headers['cache-control']).toMatch(/no-store/)
  expect(res.body).toEqual({ ownerPin: expect.stringMatching(/^\d{6}$/) })
  expect(res.body.ownerPin).not.toBe(oldPin)

  const outlet = await db.location.findByPk(p.outlet.id)
  const raw = outlet.getDataValue('laundrySettings')
  expect(raw.ownerPinHash).toMatch(/^\$2[aby]\$/)
  expect(raw.ownerPinHash).not.toContain(res.body.ownerPin)
  expect(await bcrypt.compare(res.body.ownerPin, raw.ownerPinHash)).toBe(true)
  expect(await bcrypt.compare(oldPin, raw.ownerPinHash)).toBe(false)
  expect(raw.ownerPinFailures).toBe(0)
  expect(raw.ownerPinLockedUntil).toBeNull()
  expect(outlet.laundrySettings.ownerPinHash).toBeUndefined()

  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.status).toBe(200)
  expect(detail.body.outlets.find((o) => o.id === p.outlet.id)).toMatchObject({ hasOwnerPin: true })
  expect(JSON.stringify(detail.body)).not.toContain(res.body.ownerPin)
  expect(JSON.stringify(detail.body)).not.toContain(raw.ownerPinHash)

  const rows = await db.auditLog.findAll({ where: { tenantId: p.tenant.id, action: 'reset_pin' } })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    tenantId: p.tenant.id,
    store: p.outlet.id,
    entity: 'location',
    entityId: p.outlet.id,
    userName: platformUser.userName,
    reason: REASON,
    result: 'SUCCESS',
    source: 'platform-console'
  })
  const auditJson = JSON.stringify(rows.map((r) => r.toJSON()))
  expect(auditJson).not.toContain(res.body.ownerPin)
  expect(auditJson).not.toContain(raw.ownerPinHash)
})

test('reset PIN salon: tersimpan di salonSettings dan audit reset_pin', async () => {
  const p = await provision('salon', false)
  const res = await resetPin(p.tenant.id, p.outlet.id)
  expect(res.status).toBe(200)
  expect(res.headers['cache-control']).toMatch(/no-store/)
  expect(res.body.ownerPin).toMatch(/^\d{6}$/)

  const outlet = await db.location.findByPk(p.outlet.id)
  const raw = outlet.getDataValue('salonSettings')
  expect(raw.ownerPinHash).toMatch(/^\$2[aby]\$/)
  expect(await bcrypt.compare(res.body.ownerPin, raw.ownerPinHash)).toBe(true)
  expect(raw.ownerPinFailures).toBe(0)
  expect(raw.ownerPinLockedUntil).toBeNull()
  expect(outlet.salonSettings.ownerPinHash).toBeUndefined()

  const rows = await db.auditLog.findAll({ where: { tenantId: p.tenant.id, action: 'reset_pin' } })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ store: p.outlet.id, reason: REASON, userName: platformUser.userName })
})

test('validasi, outlet tenant lain, outlet non-laundry/salon, dan non-platform 403', async () => {
  const laundry = await provision('laundry')
  const other = await provision('laundry')
  const retail = await provision('retail')
  const path = `/platform/tenants/${laundry.tenant.id}/owner/reset-pin`

  const noReason = await as('post', path).send({ outletId: laundry.outlet.id })
  expect(noReason.status).toBe(400)
  expect(noReason.body.code).toBe('VALIDATION_FAILED')
  const shortReason = await as('post', path).send({ outletId: laundry.outlet.id, reason: 'abc' })
  expect(shortReason.status).toBe(400)
  const badOutlet = await as('post', path).send({ outletId: 'bukan-angka', reason: REASON })
  expect(badOutlet.status).toBe(400)

  const noTenant = await resetPin(999999999, laundry.outlet.id)
  expect(noTenant.status).toBe(404)
  expect(noTenant.body.code).toBe('NOT_FOUND')

  const crossTenant = await resetPin(laundry.tenant.id, other.outlet.id)
  expect(crossTenant.status).toBe(404)
  expect(crossTenant.body.code).toBe('NOT_FOUND')

  const wrongType = await resetPin(retail.tenant.id, retail.outlet.id)
  expect(wrongType.status).toBe(400)
  expect(wrongType.body.code).toBe('VALIDATION_FAILED')
  expect(wrongType.body.details.issues[0].path).toBe('outletId')
  expect(await db.auditLog.count({ where: { action: 'reset_pin', tenantId: retail.tenant.id } })).toBe(0)

  const plain = await mkUser('admin', null)
  const forbidden = await resetPin(laundry.tenant.id, laundry.outlet.id, {}, await tokenFor(plain))
  expect(forbidden.status).toBe(403)
  expect(await db.auditLog.count({ where: { action: 'reset_pin', tenantId: laundry.tenant.id } })).toBe(0)
})
