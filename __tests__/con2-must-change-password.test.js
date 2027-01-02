'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-2 (G7): server-generated owner passwords set user.mustChangePassword;
// login + context expose it; POST /auth/change-password clears it and revokes
// every other session of the account.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Reset password owner lewat Console'
const NEW_PASSWORD = 'PasswordBaru2026!'

const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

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

let platformUser
let platformToken
beforeEach(async () => {
  platformUser = await db.user.create({
    userName: `con2_plat_${uniq()}`,
    email: `con2_plat_${uniq()}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  created.users.push(platformUser.id)
  platformToken = await tokenFor(platformUser)
})

const provision = async () => {
  const key = `con2-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'retail',
      tenant: { code: key.toLowerCase(), name: 'Usaha CON2' },
      outlet: { name: 'Outlet CON2', address: 'Jl. CON2', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
      owner: { fullName: 'Owner CON2', userName: `con2_own_${uniq()}`.toLowerCase(), phone: '08132345678', email: `con2_own_${uniq()}@test.com` },
      coOwners: [
        { fullName: 'Co Owner CON2', userName: `con2_co_${uniq()}`.toLowerCase(), phone: '08142345678', email: `con2_co_${uniq()}@test.com` }
      ]
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  for (const co of res.body.coOwners || []) created.users.push(co.id)
  return res.body
}

const login = (userName, password) => request(app).post('/auth/login').send({ userName, password })

test('provision owner + co-owner: login and context say mustChangePassword, add owner too', async () => {
  const p = await provision()
  const ownerLogin = await login(p.owner.userName, p.credentials.password)
  expect(ownerLogin.status).toBe(200)
  expect(ownerLogin.body.user.mustChangePassword).toBe(true)

  const co = p.coOwners[0]
  const coPassword = p.credentials.coOwners.find((c) => c.userName === co.userName).password
  const coLogin = await login(co.userName, coPassword)
  expect(coLogin.status).toBe(200)
  expect(coLogin.body.user.mustChangePassword).toBe(true)

  const ctx = await request(app)
    .get('/auth/context')
    .set('Authorization', `Bearer ${ownerLogin.body.token}`)
  expect(ctx.status).toBe(200)
  expect(ctx.body.data.context.mustChangePassword).toBe(true)

  const addedRes = await request(app)
    .post(`/platform/tenants/${p.tenant.id}/owners`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({
      fullName: 'Owner Tambahan',
      userName: `con2_add_${uniq()}`.toLowerCase(),
      phone: '08152345678',
      email: `con2_add_${uniq()}@test.com`,
      reason: 'Tambah owner cabang'
    })
  expect(addedRes.status).toBe(201)
  created.users.push(addedRes.body.owner.id)
  const added = await db.user.findByPk(addedRes.body.owner.id)
  expect(added.mustChangePassword).toBe(true)
})

test('change-password clears the flag, keeps this session, revokes the others, old password stops', async () => {
  const p = await provision()
  const first = await login(p.owner.userName, p.credentials.password)
  const second = await login(p.owner.userName, p.credentials.password)
  expect(first.status).toBe(200)
  expect(second.status).toBe(200)

  const res = await request(app)
    .post('/auth/change-password')
    .set('Authorization', `Bearer ${first.body.token}`)
    .send({ currentPassword: p.credentials.password, newPassword: NEW_PASSWORD })
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ success: true })

  const user = await db.user.findByPk(p.owner.id)
  expect(user.mustChangePassword).toBe(false)
  expect((await request(app).get('/auth/context').set('Authorization', `Bearer ${first.body.token}`)).status).toBe(200)
  expect((await request(app).get('/auth/context').set('Authorization', `Bearer ${second.body.token}`)).status).toBe(401)

  expect((await login(p.owner.userName, p.credentials.password)).status).toBe(401)
  const fresh = await login(p.owner.userName, NEW_PASSWORD)
  expect(fresh.status).toBe(200)
  expect(fresh.body.user.mustChangePassword).toBe(false)

  const audits = await db.auditLog.findAll({ where: { userId: p.owner.id, action: 'change_password' }, raw: true })
  expect(audits.length).toBe(1)
  expect(JSON.stringify(audits)).not.toContain(NEW_PASSWORD)
})

test('change-password validation: wrong current password, short or username password rejected', async () => {
  const p = await provision()
  const first = await login(p.owner.userName, p.credentials.password)
  const call = (body) =>
    request(app).post('/auth/change-password').set('Authorization', `Bearer ${first.body.token}`).send(body)

  // 401 means "session gone" to every app and would sign the owner out.
  const wrong = await call({ currentPassword: 'salah-password', newPassword: NEW_PASSWORD })
  expect(wrong.status).toBe(400)
  expect(wrong.body.code).toBe('INVALID_PASSWORD')
  const same = await call({ currentPassword: p.credentials.password, newPassword: p.credentials.password })
  expect(same.status).toBe(400)
  expect(same.body.message).toBe('Password baru harus berbeda dari password saat ini')
  expect((await call({ currentPassword: p.credentials.password, newPassword: 'pendek' })).status).toBe(400)
  expect((await call({ currentPassword: p.credentials.password, newPassword: p.owner.userName })).status).toBe(400)
  expect((await request(app).post('/auth/change-password').send({ currentPassword: p.credentials.password, newPassword: NEW_PASSWORD })).status).toBe(401)
  expect((await db.user.findByPk(p.owner.id)).mustChangePassword).toBe(true)
})

test('guessing the current password is limited per account', async () => {
  const p = await provision()
  const { body } = await login(p.owner.userName, p.credentials.password)
  const guess = () =>
    request(app)
      .post('/auth/change-password')
      .set('Authorization', `Bearer ${body.token}`)
      .send({ currentPassword: 'salah-password', newPassword: NEW_PASSWORD })
  for (let i = 0; i < 10; i++) expect((await guess()).status).toBe(400)
  const blocked = await guess()
  expect(blocked.status).toBe(429)
  expect(blocked.body.code).toBe('RATE_LIMITED')
})

test('random platform reset sets mustChangePassword; admin-set (CON-9B) and one-time link do not', async () => {
  const p1 = await provision()
  const reset = await request(app)
    .post(`/platform/tenants/${p1.tenant.id}/owner/reset-password`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ reason: REASON })
  expect(reset.status).toBe(200)
  expect((await db.user.findByPk(p1.owner.id)).mustChangePassword).toBe(true)

  const p2 = await provision()
  const set = await request(app)
    .post(`/platform/tenants/${p2.tenant.id}/owners/${p2.owner.id}/set-password`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ password: NEW_PASSWORD, reason: REASON })
  expect(set.status).toBe(200)
  expect((await db.user.findByPk(p2.owner.id)).mustChangePassword).toBe(false)

  const p3 = await provision()
  const link = await request(app)
    .post(`/platform/tenants/${p3.tenant.id}/owners/${p3.owner.id}/password-link`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ reason: REASON })
  expect(link.status).toBe(200)
  const token = new URL(link.body.url).searchParams.get('token')
  const consume = await request(app).post('/auth/password-link/consume').send({ token, newPassword: NEW_PASSWORD })
  expect(consume.status).toBe(200)
  expect((await db.user.findByPk(p3.owner.id)).mustChangePassword).toBe(false)
})
