'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-6: POST /platform/tenants/:id/owners — add an owner account to an
// existing tenant (same shape/role as the provisioning owner, home store =
// main outlet, tenant_admin membership via createMembership), server-generated
// password returned once (no-store), audited as add_owner, max 5 active owners.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Owner kedua untuk cabang baru'

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `con6_${uniq()}`,
    email: `con6_${uniq()}@test.com`,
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

const provision = async () => {
  const key = `con6-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'fnb',
      tenant: { code: `con6-${uniq()}`.toLowerCase(), name: 'Usaha CON6' },
      outlet: {
        name: 'Outlet CON6',
        address: 'Jl. CON6',
        timezone: 'Asia/Jakarta',
        openTime: '08:00',
        closeTime: '22:00'
      },
      owner: {
        fullName: 'Owner CON6',
        userName: `con6_own_${uniq()}`,
        phone: '08132345678',
        email: `con6_own_${uniq()}@test.com`
      }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return res.body
}

const as = (method, path, token = platformToken) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`)

const ownerBody = (extra = {}) => ({
  fullName: 'Owner Dua',
  userName: `con6_own_${uniq()}`.toLowerCase(),
  phone: '081212345678',
  email: `con6_${uniq()}@test.com`,
  reason: REASON,
  ...extra
})

test('POST owners membuat akun owner + membership tenant_admin, password sekali, audit add_owner', async () => {
  const p = await provision()
  const input = ownerBody()
  const res = await as('post', `/platform/tenants/${p.tenant.id}/owners`).send(input)

  expect(res.status).toBe(201)
  expect(res.headers['cache-control']).toMatch(/no-store/)
  expect(res.body).toEqual({
    owner: {
      id: expect.any(Number),
      fullName: 'Owner Dua',
      userName: input.userName,
      phone: '081212345678',
      email: input.email,
      status: 'ACTIVE'
    },
    credentials: { password: expect.any(String) }
  })
  expect(res.body.credentials.password.length).toBeGreaterThanOrEqual(8)

  const user = await db.user.findByPk(res.body.owner.id)
  expect(user).toMatchObject({
    roleType: 'super_admin',
    userType: 'admin',
    fullName: 'Owner Dua',
    userName: input.userName,
    phoneNumber: '081212345678',
    email: input.email,
    status: 'active',
    store: p.outlet.id
  })
  expect(user.password).not.toBe(res.body.credentials.password)

  const membership = await db.tenantMembership.findOne({
    where: { tenantId: p.tenant.id, userId: user.id }
  })
  expect(membership).toMatchObject({ role: 'tenant_admin', status: 'ACTIVE' })
  created.users.push(user.id)

  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.status).toBe(200)
  expect(detail.body.ownerCount).toBe(2)
  expect(detail.body.owners.map((o) => o.id)).toEqual([p.owner.id, user.id])
  expect(detail.body.recentAudit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ actor: platformUser.userName, action: 'add_owner', reason: REASON, result: 'SUCCESS' })
    ])
  )

  const rows = await db.auditLog.findAll({
    where: { tenantId: p.tenant.id, action: 'add_owner' }
  })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    tenantId: p.tenant.id,
    store: p.outlet.id,
    entityId: user.id,
    userName: platformUser.userName,
    reason: REASON,
    source: 'platform-console',
    result: 'SUCCESS'
  })
  expect(JSON.stringify(rows.map((r) => r.toJSON()))).not.toContain(res.body.credentials.password)

  // Password yang dikembalikan bekerja untuk login owner baru.
  const login = await request(app)
    .post('/auth/login')
    .send({ userName: input.userName, password: res.body.credentials.password })
  expect(login.status).toBe(200)
  expect(login.body.token).toEqual(expect.any(String))
})

test('maksimal 5 owner aktif → 409 INVALID_STATE', async () => {
  const p = await provision()
  for (let i = 0; i < 4; i += 1) {
    const res = await as('post', `/platform/tenants/${p.tenant.id}/owners`).send(
      ownerBody({ userName: `con6_many_${i}_${uniq()}`.toLowerCase(), email: `con6_many_${i}_${uniq()}@test.com` })
    )
    expect(res.status).toBe(201)
    created.users.push(res.body.owner.id)
  }
  const blocked = await as('post', `/platform/tenants/${p.tenant.id}/owners`).send(
    ownerBody({ userName: `con6_over_${uniq()}`.toLowerCase(), email: `con6_over_${uniq()}@test.com` })
  )
  expect(blocked.status).toBe(409)
  expect(blocked.body.code).toBe('INVALID_STATE')

  const activeOwners = await db.tenantMembership.count({
    where: { tenantId: p.tenant.id, role: 'tenant_admin', status: 'ACTIVE' }
  })
  expect(activeOwners).toBe(5)
})

test('validasi: reason/nama/username/email wajib benar, username/email unik, 404, 403', async () => {
  const p = await provision()
  const path = `/platform/tenants/${p.tenant.id}/owners`

  const noReason = await as('post', path).send(ownerBody({ reason: undefined }))
  expect(noReason.status).toBe(400)
  const shortReason = await as('post', path).send(ownerBody({ reason: 'abc' }))
  expect(shortReason.status).toBe(400)
  const badUserName = await as('post', path).send(ownerBody({ userName: 'Bad User' }))
  expect(badUserName.status).toBe(400)
  const noName = await as('post', path).send(ownerBody({ fullName: '' }))
  expect(noName.status).toBe(400)
  const badEmail = await as('post', path).send(ownerBody({ email: 'bukan-email' }))
  expect(badEmail.status).toBe(400)

  const dupUserName = await as('post', path).send(ownerBody({ userName: p.owner.userName }))
  expect(dupUserName.status).toBe(409)
  expect(dupUserName.body.code).toBe('USERNAME_TAKEN')

  const ownerUser = await db.user.findByPk(p.owner.id)
  const dupEmail = await as('post', path).send(ownerBody({ email: ownerUser.email }))
  expect(dupEmail.status).toBe(409)
  expect(dupEmail.body.code).toBe('EMAIL_TAKEN')

  const missingTenant = await as('post', '/platform/tenants/99999999/owners').send(ownerBody())
  expect(missingTenant.status).toBe(404)

  const plain = await mkUser('admin', null)
  const forbidden = await as('post', path, await tokenFor(plain)).send(ownerBody())
  expect(forbidden.status).toBe(403)
})

test('tenant tidak aktif → 409 INVALID_STATE', async () => {
  const p = await provision()
  await db.tenant.update({ status: 'suspended' }, { where: { id: p.tenant.id } })
  const res = await as('post', `/platform/tenants/${p.tenant.id}/owners`).send(ownerBody())
  expect(res.status).toBe(409)
  expect(res.body.code).toBe('INVALID_STATE')
})

test('tanpa telepon/email tetap bisa (disimpan null)', async () => {
  const p = await provision()
  const input = ownerBody({ phone: undefined, email: undefined })
  delete input.phone
  delete input.email
  const res = await as('post', `/platform/tenants/${p.tenant.id}/owners`).send(input)
  expect(res.status).toBe(201)
  created.users.push(res.body.owner.id)
  expect(res.body.owner.phone).toBeNull()
  expect(res.body.owner.email).toBeNull()
})
