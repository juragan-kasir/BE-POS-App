'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-9A: the console issues a one-time link; the owner sets their own
// password with it. The token is stored hashed, works once, for 15 minutes.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { setPasswordUrl, hashToken } = require('../api/service/passwordLink')
const migration = require('../db/migrations/20261223000001-owner-credential-link')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Owner minta atur password sendiri'
const NEW_PASSWORD = 'warung-baru-2026'
let ip = 1

const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)
const mkUser = async (roleType, store = null) => {
  const name = `con9_${uniq()}`
  const user = await db.user.create({ userName: name, email: `${name}@test.com`, roleType, userType: 'admin', store, status: 'active' })
  created.users.push(user.id)
  return user
}

let platformToken
// Both limiters count per visitor (IP, or the signed-in admin), so every test
// is its own visitor and its own admin.
beforeEach(async () => {
  ip++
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
  const key = `con9-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'retail',
      tenant: { code: key.toLowerCase(), name: 'Usaha CON9' },
      outlet: { name: 'Outlet CON9', address: 'Jl. CON9', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
      owner: { fullName: 'Owner CON9', userName: `con9_own_${uniq()}`, phone: '08132345678' }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return { tenantId: res.body.tenant.id, owner: res.body.owner, password: res.body.credentials.password }
}

const issue = (p, token = platformToken, body = { reason: REASON }) =>
  request(app)
    .post(`/platform/tenants/${p.tenantId}/owners/${p.owner.id}/password-link`)
    .set('Authorization', `Bearer ${token}`)
    .send(body)
const tokenOf = (res) => new URL(res.body.url).searchParams.get('token')
const consume = (token, newPassword = NEW_PASSWORD) =>
  request(app).post('/auth/password-link/consume').set('X-Forwarded-For', `10.9.0.${ip}`).send({ token, newPassword })
const login = (userName, password) => request(app).post('/auth/login').send({ userName, password })
const expectInvalid = (res) => {
  expect(res.status).toBe(400)
  expect(res.body.code).toBe('TOKEN_INVALID')
}

test('link → owner sets a password: old one stops, new one works, sessions end', async () => {
  const p = await provision()
  const ownerRow = await db.user.findByPk(p.owner.id)
  const ownerSession = await tokenFor(ownerRow)
  const before = Date.now()

  const res = await issue(p)
  expect(res.status).toBe(200)
  expect(res.headers['cache-control']).toBe('no-store')
  expect(new URL(res.body.url).pathname).toBe('/set-password')
  const ttl = new Date(res.body.expiresAt).getTime() - before
  expect(ttl).toBeGreaterThan(14 * 60 * 1000)
  expect(ttl).toBeLessThan(16 * 60 * 1000)
  // Issuing alone changes nothing for the owner.
  expect((await login(p.owner.userName, p.password)).status).toBe(200)

  expect((await consume(tokenOf(res))).status).toBe(200)
  expect((await login(p.owner.userName, p.password)).status).toBe(401)
  expect((await login(p.owner.userName, NEW_PASSWORD)).status).toBe(200)
  const old = await request(app).get('/auth/context').set('Authorization', `Bearer ${ownerSession}`)
  expect(old.status).toBe(401)
})

test('the raw token and password are never stored or audited', async () => {
  const p = await provision()
  const token = tokenOf(await issue(p))
  await consume(token)
  const rows = await db.passwordLink.findAll({ where: { userId: p.owner.id }, raw: true })
  expect(rows).toHaveLength(1)
  expect(rows[0].tokenHash).toBe(hashToken(token))
  const audits = await db.auditLog.findAll({ where: { tenantId: p.tenantId }, raw: true })
  expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(['password_link', 'owner_set_password']))
  const stored = JSON.stringify([rows, audits])
  expect(stored).not.toContain(token)
  expect(stored).not.toContain(NEW_PASSWORD)
})

test('a link works once, also when two requests race', async () => {
  const p = await provision()
  const token = tokenOf(await issue(p))
  const results = await Promise.all([consume(token, 'pertama-1234'), consume(token, 'kedua-12345')])
  expect(results.map((r) => r.status).sort()).toEqual([200, 400])
  expectInvalid(await consume(token))
})

test('expired, unknown, replaced and reset links are refused with one code', async () => {
  const p = await provision()
  const first = tokenOf(await issue(p))
  const second = tokenOf(await issue(p))
  expectInvalid(await consume(first))
  expectInvalid(await consume('tidak-ada'))

  await db.passwordLink.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { tokenHash: hashToken(second) } })
  expectInvalid(await consume(second))

  const third = tokenOf(await issue(p))
  const reset = await request(app)
    .post(`/platform/tenants/${p.tenantId}/owners/${p.owner.id}/reset-password`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ reason: REASON })
  expect(reset.status).toBe(200)
  expectInvalid(await consume(third))
  expect((await login(p.owner.userName, reset.body.password)).status).toBe(200)
})

test('a suspended tenant gets no link and its open link stops working', async () => {
  const p = await provision()
  const token = tokenOf(await issue(p))
  await db.tenant.update({ status: 'suspended' }, { where: { id: p.tenantId } })
  expectInvalid(await consume(token))
  const res = await issue(p)
  expect(res.status).toBe(409)
  expect(res.body.code).toBe('INVALID_STATE')
})

test('password rules leave the link usable', async () => {
  const p = await provision()
  const token = tokenOf(await issue(p))
  for (const bad of ['pendek', 'x'.repeat(121), p.owner.userName.toUpperCase()]) {
    const res = await consume(token, bad)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
  }
  expect((await consume(token)).status).toBe(200)
})

test('platform admin only; reason required; owner must belong to the tenant', async () => {
  const p = await provision()
  const other = await provision()
  const storeAdmin = await mkUser('admin')
  expect((await issue(p, await tokenFor(storeAdmin))).status).toBe(403)
  expect((await issue(p, platformToken, {})).status).toBe(400)
  expect((await issue({ tenantId: p.tenantId, owner: other.owner })).status).toBe(404)
  expect(await db.passwordLink.count({ where: { userId: [p.owner.id, other.owner.id] } })).toBe(0)
})

test('the public endpoint allows ten tries per 15 minutes per IP', async () => {
  const statuses = []
  for (let i = 0; i < 11; i++) statuses.push((await consume('salah')).status)
  expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true)
  expect(statuses[10]).toBe(429)
})

test('the page sits next to the login page, keeping a path prefix', () => {
  const saved = process.env.APP_URL_FNB
  try {
    process.env.APP_URL_FNB = 'https://app.example/fnb/login?x=1'
    expect(setPasswordUrl('fnb', 'abc')).toBe('https://app.example/fnb/set-password?token=abc')
    process.env.APP_URL_FNB = 'https://app.example'
    expect(setPasswordUrl('fnb', 'abc')).toBe('https://app.example/set-password?token=abc')
  } finally {
    if (saved === undefined) delete process.env.APP_URL_FNB
    else process.env.APP_URL_FNB = saved
  }
})

test('migration B39 is replay-safe', async () => {
  await expect(migration.up(db.sequelize.getQueryInterface(), db.Sequelize)).resolves.toBeUndefined()
})
