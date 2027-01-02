'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-4 (Console F-CON-3): provisioning stores tenant city/phone on the main
// outlet and platform admins can edit name/city/phone with a mandatory reason
// (audited as update_tenant, source platform-console). Real Postgres test DB.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Koreksi data usaha dari pemilik'

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `con4_${uniq()}`,
    email: `con4_${uniq()}@test.com`,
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

beforeAll(async () => {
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

const provision = async ({ city, phone } = {}) => {
  const key = `con4-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'fnb',
      tenant: {
        code: `con4-${uniq()}`.toLowerCase(),
        name: 'Usaha CON4',
        ...(city !== undefined ? { city } : {}),
        ...(phone !== undefined ? { phone } : {})
      },
      outlet: { name: 'Outlet CON4', address: 'Jl. CON4', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
      owner: { fullName: 'Owner CON4', userName: `con4_own_${uniq()}`, phone: '08132345678', withOwnerPin: false }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return res.body
}

const as = (method, path, token = platformToken) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`)

test('F-CON-3: provisioning menyimpan city/phone tenant di outlet utama', async () => {
  const p = await provision({ city: 'Bandung', phone: '0812-1111-2222' })
  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.status).toBe(200)
  expect(detail.body.city).toBe('Bandung')
  expect(detail.body.phone).toBe('0812-1111-2222')
})

test('PATCH /platform/tenants/:id mengubah name/city/phone + audit update_tenant', async () => {
  const p = await provision({ city: 'Bandung', phone: '0812-1111-2222' })
  const res = await as('patch', `/platform/tenants/${p.tenant.id}`).send({
    name: 'Usaha CON4 Baru',
    city: 'Surabaya',
    phone: '0813-9999-0000',
    reason: REASON
  })
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ id: p.tenant.id, name: 'Usaha CON4 Baru', city: 'Surabaya', phone: '0813-9999-0000' })

  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.body).toMatchObject({ name: 'Usaha CON4 Baru', city: 'Surabaya', phone: '0813-9999-0000' })

  const rows = await db.auditLog.findAll({ where: { tenantId: p.tenant.id, action: 'update_tenant' }, order: [['id', 'ASC']] })
  expect(rows).toHaveLength(1)
  const row = rows[0]
  expect(row.source).toBe('platform-console')
  expect(row.reason).toBe(REASON)
  expect(row.userName).toBe(platformUser.userName)
  expect(row.entity).toBe('tenant')
  expect(row.entityId).toBe(p.tenant.id)
  expect(row.oldValues).toMatchObject({ name: 'Usaha CON4', city: 'Bandung', phone: '0812-1111-2222' })
  expect(row.newValues).toMatchObject({ name: 'Usaha CON4 Baru', city: 'Surabaya', phone: '0813-9999-0000' })
})

test('PATCH butuh reason dan minimal satu field', async () => {
  const p = await provision({ city: 'Bandung', phone: '0812' })
  const noReason = await as('patch', `/platform/tenants/${p.tenant.id}`).send({ name: 'Tanpa Alasan' })
  expect(noReason.status).toBe(400)
  const noField = await as('patch', `/platform/tenants/${p.tenant.id}`).send({ reason: REASON })
  expect(noField.status).toBe(400)
  const shortReason = await as('patch', `/platform/tenants/${p.tenant.id}`).send({ name: 'X', reason: 'abc' })
  expect(shortReason.status).toBe(400)
  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.body.name).toBe('Usaha CON4')
})

test('PATCH ditolak 403 untuk non-platform admin', async () => {
  const p = await provision({ city: 'Bandung', phone: '0812' })
  const plain = await mkUser('admin', null)
  const res = await as('patch', `/platform/tenants/${p.tenant.id}`, await tokenFor(plain)).send({ name: 'Nope', reason: REASON })
  expect(res.status).toBe(403)
})
