'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// QA 2027-01-01 (Console UI/UX audit, P0): an audit reason held what looked
// like the owner's password. auditLog is append-only, so a credential must be
// refused before it is written, and an old one must not be sent out.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { recordAudit } = require('../utils/auditLog')
const {
  looksLikeCredential,
  mentionsUserName
} = require('../utils/auditReason')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () =>
  `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
// Letters and dots only: caught by the username rule, not the password one.
const ownerName = () =>
  `siti.${uniq().replace(/\d/g, (d) => 'abcdefghij'[Number(d)])}`
const created = { users: [], tenants: [], keys: [] }
const NEW_PASSWORD = 'rahasia warung'
const OK_REASON = 'Owner lupa password, minta lewat telepon'

let token
beforeEach(async () => {
  const name = `auditreason_${uniq()}`
  const admin = await db.user.create({
    userName: name,
    email: `${name}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  created.users.push(admin.id)
  token = await signSessionToken(
    { id: admin.id, userName: name, roleType: 'super_admin', store: null },
    JWT_SECRET
  )
})

afterAll(async () => {
  const where = { tenantId: created.tenants }
  await db.provisioningIdempotency.destroy({
    where: { idempotencyKey: created.keys },
    force: true
  })
  await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
  await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  await db.tenantMembership.destroy({
    where: { userId: created.users },
    force: true
  })
  await db.authorizationContextSession.destroy({
    where: { userId: created.users }
  })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

const post = (path, body) =>
  request(app)
    .post(`/platform${path}`)
    .set('Authorization', `Bearer ${token}`)
    .send(body)
const get = (path) =>
  request(app).get(`/platform${path}`).set('Authorization', `Bearer ${token}`)

const provision = async () => {
  const key = `auditreason-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'retail',
      tenant: { code: key, name: 'Usaha Audit' },
      owner: { fullName: 'Owner Audit', userName: ownerName() }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return {
    id: res.body.tenant.id,
    owner: res.body.owner,
    password: res.body.credentials.password
  }
}

const expectReasonRefused = (res) => {
  expect(res.status).toBe(400)
  expect(res.body.code).toBe('VALIDATION_FAILED')
  expect(res.body.details.issues.map((i) => i.path)).toEqual(['reason'])
}

test('set-password refuses a reason holding the new password or the username', async () => {
  const t = await provision()
  const path = `/tenants/${t.id}/owners/${t.owner.id}/set-password`
  for (const reason of [
    `Diganti ke ${NEW_PASSWORD}`,
    `diganti ke ${NEW_PASSWORD.toUpperCase()} ya`,
    `Akun ${t.owner.userName} minta ganti`
  ]) {
    const res = await post(path, { password: NEW_PASSWORD, reason })
    expectReasonRefused(res)
    expect(JSON.stringify(res.body)).not.toContain(NEW_PASSWORD)
  }
  const login = await request(app)
    .post('/auth/login')
    .send({ userName: t.owner.userName, password: t.password })
  expect(login.status).toBe(200)
  expect(
    await db.auditLog.count({
      where: { tenantId: t.id, action: 'set_password' }
    })
  ).toBe(0)
  expect(
    (await post(path, { password: NEW_PASSWORD, reason: OK_REASON })).status
  ).toBe(200)
})

test('every credential action refuses a reason that looks like a password', async () => {
  const t = await provision()
  const owner = `/tenants/${t.id}/owners/${t.owner.id}`
  const reason = 'Ganti jadi warung2026'
  expectReasonRefused(await post(`${owner}/reset-password`, { reason }))
  expectReasonRefused(await post(`${owner}/password-link`, { reason }))
  expectReasonRefused(
    await post(`/tenants/${t.id}/owner/reset-pin`, { outletId: 1, reason })
  )
  expectReasonRefused(
    await post(`/tenants/${t.id}/owners`, {
      fullName: 'Owner Dua',
      userName: ownerName(),
      reason
    })
  )
  // The username check runs after the owner is found.
  const named = { reason: `Reset akun ${t.owner.userName}` }
  expectReasonRefused(await post(`${owner}/reset-password`, named))
  expectReasonRefused(await post(`${owner}/password-link`, named))
  const second = ownerName()
  expectReasonRefused(
    await post(`/tenants/${t.id}/owners`, {
      fullName: 'Owner Dua',
      userName: second,
      reason: `Tambah akun ${second}`
    })
  )
  expect(
    await db.auditLog.count({
      where: {
        tenantId: t.id,
        action: ['reset_password', 'password_link', 'reset_pin', 'add_owner']
      }
    })
  ).toBe(0)
})

test('an old reason that looks like a password is hidden in every audit read', async () => {
  const t = await provision()
  const write = (action, reason) =>
    recordAudit({
      actor: { type: 'USER', id: null, name: 'lama' },
      action,
      entity: 'user',
      entityId: t.owner.id,
      tenantId: t.id,
      reason,
      result: 'SUCCESS',
      source: 'platform-console'
    })
  await write('set_password', 'warunglama88')
  await write('set_password', OK_REASON)
  await write('suspend', 'Menunggak faktur INV2026001')

  const list = await get(`/audit?tenantId=${t.id}`)
  const detail = await get(`/tenants/${t.id}`)
  const log = await request(app)
    .get('/audit-log?limit=50')
    .set('Authorization', `Bearer ${token}`)
  expect(log.status).toBe(200)
  const logRows = log.body.data.filter((r) => Number(r.tenantId) === t.id)
  for (const rows of [list.body.items, detail.body.recentAudit, logRows]) {
    const reasons = rows.map((r) => r.reason)
    expect(reasons).toContain('[disembunyikan: mirip password]')
    expect(reasons).toContain(OK_REASON)
    expect(reasons).toContain('Menunggak faktur INV2026001')
    expect(JSON.stringify(rows)).not.toContain('warunglama88')
  }
})

describe('reason rules', () => {
  test.each([
    'warung2026',
    'Password: rahasia',
    'kata sandi = rahasia',
    'pass:abc',
    'PIN 123456',
    'P@ssword!',
    'jadi Laundry-28'
  ])('%s looks like a credential', (reason) => {
    expect(looksLikeCredential(reason)).toBe(true)
  })

  test.each([
    OK_REASON,
    'Owner lupa PIN',
    'Ganti HP 081234567890 tanggal 2027-01-02',
    'Tiket TICKET-1234',
    'Chat https://wa.me/abc12345 dari budi88@contoh.com',
    'Owner kedua untuk cabang baru',
    'Permintaan owner (telepon), sudah diverifikasi!'
  ])('%s is a normal reason', (reason) => {
    expect(looksLikeCredential(reason)).toBe(false)
  })

  test('a username that is an ordinary word counts only after @', () => {
    expect(mentionsUserName('Owner lupa password', 'owner')).toBe(false)
    expect(mentionsUserName('Akun @Owner terkunci', 'owner')).toBe(true)
    expect(mentionsUserName('Akun siti.rahma, lupa', 'siti.rahma')).toBe(true)
    expect(mentionsUserName('Akun siti.rahmawati', 'siti.rahma')).toBe(false)
  })
})
