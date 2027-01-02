'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-9B: the admin sets the password the owner dictates. It is never sent
// back, logged or audited.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Owner menyebutkan password lewat telepon'
const NEW_PASSWORD = 'warung-baru-2026'

const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)
const mkUser = async (roleType, store = null) => {
  const name = `con9b_${uniq()}`
  const user = await db.user.create({ userName: name, email: `${name}@test.com`, roleType, userType: 'admin', store, status: 'active' })
  created.users.push(user.id)
  return user
}

let platformToken
// The write limiter counts per admin, so every test has its own.
beforeEach(async () => {
  platformToken = await tokenFor(await mkUser('super_admin'))
})

afterAll(async () => {
  await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
  await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

const provision = async () => {
  const key = `con9b-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'retail',
      tenant: { code: key.toLowerCase(), name: 'Usaha CON9' },
      outlet: { name: 'Outlet CON9', address: 'Jl. CON9', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
      owner: { fullName: 'Owner CON9', userName: `con9b_own_${uniq()}`, phone: '08132345678' }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return { tenantId: res.body.tenant.id, owner: res.body.owner, password: res.body.credentials.password }
}

const setPassword = (p, body = { password: NEW_PASSWORD, reason: REASON }, token = platformToken) =>
  request(app)
    .post(`/platform/tenants/${p.tenantId}/owners/${p.owner.id}/set-password`)
    .set('Authorization', `Bearer ${token}`)
    .send(body)
const login = (userName, password) => request(app).post('/auth/login').send({ userName, password })

test('the new password works, the old one and running sessions stop, open links close', async () => {
  const p = await provision()
  const session = await tokenFor(await db.user.findByPk(p.owner.id))
  const link = await request(app)
    .post(`/platform/tenants/${p.tenantId}/owners/${p.owner.id}/password-link`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ reason: REASON })
  expect(link.status).toBe(200)

  const res = await setPassword(p)
  expect(res.status).toBe(200)
  expect(res.headers['cache-control']).toBe('no-store')
  expect(res.body).toEqual({ ok: true, otherTenantCount: 0 })
  expect((await login(p.owner.userName, p.password)).status).toBe(401)
  expect((await login(p.owner.userName, NEW_PASSWORD)).status).toBe(200)
  expect((await request(app).get('/auth/context').set('Authorization', `Bearer ${session}`)).status).toBe(401)
  expect(await db.passwordLink.count({ where: { userId: p.owner.id, usedAt: null } })).toBe(0)
})

test('the password is not stored in clear, audited or logged', async () => {
  const p = await provision()
  const spies = ['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}))
  expect((await setPassword(p)).status).toBe(200)
  const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls))
  spies.forEach((s) => s.mockRestore())
  const audits = await db.auditLog.findAll({ where: { tenantId: p.tenantId }, raw: true })
  expect(audits.find((a) => a.action === 'set_password')).toBeDefined()
  const user = await db.sequelize.query('SELECT * FROM "user" WHERE id = :id', {
    replacements: { id: p.owner.id },
    type: db.Sequelize.QueryTypes.SELECT
  })
  expect(JSON.stringify([audits, user]) + logged).not.toContain(NEW_PASSWORD)
})

test('too short, equal to the username or without a reason: nothing changes', async () => {
  const p = await provision()
  for (const body of [
    { password: 'pendek', reason: REASON },
    { password: 'x'.repeat(121), reason: REASON },
    { password: p.owner.userName.toUpperCase(), reason: REASON },
    { password: NEW_PASSWORD }
  ]) {
    const res = await setPassword(p, body)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
  }
  expect((await login(p.owner.userName, p.password)).status).toBe(200)
})

test('platform admin only, and only for an owner of this tenant', async () => {
  const p = await provision()
  const other = await provision()
  const owner = await db.user.findByPk(p.owner.id)
  expect((await setPassword(p, undefined, await tokenFor(owner))).status).toBe(403)
  expect((await setPassword({ ...p, owner: other.owner })).status).toBe(404)
  expect((await login(p.owner.userName, p.password)).status).toBe(200)
})
