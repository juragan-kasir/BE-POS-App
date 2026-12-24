'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// DR-33 (BA §35.16, BR-ORG-008…013): a demo tenant expires. The Console sets
// the period (5d / 14d / 30d / 60d); once it has passed every account of the
// tenant is refused at login and mid-session with 403 DEMO_EXPIRED, customer
// QR ordering is refused too, platform admins are unaffected, and setting a
// new period restores access. Suspended tenants keep the generic G-15 403.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { DEMO_DURATIONS, demoExpiresAtFor, isDemoExpired } = require('../utils/demoExpiry')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const DAY = 24 * 60 * 60 * 1000
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
let platformToken

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({ userName: `dr33_${uniq()}`, email: `dr33_${uniq()}@test.com`, roleType, store, status: 'active' })
  created.users.push(user.id)
  return user
}
const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const provision = (tenantPatch = {}) => {
  const key = `dr33-${uniq()}`
  created.keys.push(key)
  return request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'fnb',
      tenant: { code: `dr33-${uniq()}`.toLowerCase(), name: 'Demo DR33', ...tenantPatch },
      outlet: { name: 'Outlet DR33', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '21:00' },
      owner: { fullName: 'Owner DR33', userName: `dr33_own_${uniq()}` }
    })
}
const track = (res) => {
  if (res.body?.tenant?.id) {
    created.tenants.push(res.body.tenant.id)
    created.users.push(res.body.owner.id)
  }
  return res
}
const login = (userName, password) => request(app).post('/auth/login').send({ userName, password })
const setDemo = (tenantId, body, token = platformToken) =>
  request(app).post(`/platform/tenants/${tenantId}/demo`).set('Authorization', `Bearer ${token}`).send(body)
const expire = (tenantId) =>
  db.tenant.update({ isDemo: true, demoExpiresAt: new Date(Date.now() - 60 * 1000) }, { where: { id: tenantId } })

beforeAll(async () => {
  platformToken = await tokenFor(await mkUser('super_admin', null))
})

afterAll(async () => {
  if (created.keys.length) await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.tenants.length) {
    await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  }
  await db.sequelize.close()
})

describe('demo periods', () => {
  test('the four periods the Console offers', () => {
    expect(DEMO_DURATIONS).toEqual({ '5d': 5, '14d': 14, '30d': 30, '60d': 60 })
    const now = new Date('2026-12-19T10:00:00.000Z')
    expect(demoExpiresAtFor('14d', now).toISOString()).toBe('2027-01-02T10:00:00.000Z')
    expect(() => demoExpiresAtFor('7d', now)).toThrow()
  })

  test('expired only for a demo tenant whose end is reached', () => {
    const now = new Date('2026-12-19T10:00:00.000Z')
    expect(isDemoExpired({ isDemo: true, demoExpiresAt: new Date('2026-12-19T10:00:00.000Z') }, now)).toBe(true)
    expect(isDemoExpired({ isDemo: true, demoExpiresAt: new Date('2026-12-19T10:00:01.000Z') }, now)).toBe(false)
    expect(isDemoExpired({ isDemo: true, demoExpiresAt: null }, now)).toBe(false)
    expect(isDemoExpired({ isDemo: false, demoExpiresAt: new Date('2020-01-01') }, now)).toBe(false)
  })
})

describe('Console: set the demo period', () => {
  test('provisioning stores demoExpiresAt from tenant.demoDuration', async () => {
    const before = Date.now()
    const res = track(await provision({ isDemo: true, demoDuration: '5d' }))
    expect(res.status).toBe(201)
    const at = new Date(res.body.tenant.demoExpiresAt).getTime()
    expect(at).toBeGreaterThanOrEqual(before + 5 * DAY - 1000)
    expect(at).toBeLessThanOrEqual(Date.now() + 5 * DAY + 1000)
    const row = await db.tenant.findByPk(res.body.tenant.id)
    expect(row.isDemo).toBe(true)
    expect(new Date(row.demoExpiresAt).getTime()).toBe(at)
  })

  test('a demo period without isDemo is rejected', async () => {
    const res = await provision({ isDemo: false, demoDuration: '14d' })
    expect(res.status).toBe(400)
  })

  test('the platform list shows demoExpiresAt and demoExpired', async () => {
    const res = track(await provision({ isDemo: true, demoDuration: '30d' }))
    await expire(res.body.tenant.id)
    const list = await request(app)
      .get(`/platform/tenants?search=${res.body.tenant.code}`)
      .set('Authorization', `Bearer ${platformToken}`)
    expect(list.status).toBe(200)
    const rows = list.body.items || list.body.rows || list.body.data?.items || []
    const row = rows.find((r) => r.id === res.body.tenant.id)
    expect(row.isDemo).toBe(true)
    expect(row.demoExpired).toBe(true)
    expect(new Date(row.demoExpiresAt).getTime()).toBeLessThan(Date.now())
  })

  test('POST /platform/tenants/:id/demo sets, extends and ends the demo', async () => {
    const res = track(await provision({ isDemo: true, demoDuration: '5d' }))
    const id = res.body.tenant.id

    const extended = await setDemo(id, { duration: '60d' })
    expect(extended.status).toBe(200)
    expect(extended.body.tenant.isDemo).toBe(true)
    expect(new Date(extended.body.tenant.demoExpiresAt).getTime()).toBeGreaterThan(Date.now() + 59 * DAY)

    const ended = await setDemo(id, { duration: null })
    expect(ended.status).toBe(200)
    expect(ended.body.tenant.isDemo).toBe(false)
    expect(ended.body.tenant.demoExpiresAt).toBeNull()

    expect((await setDemo(id, { duration: '7d' })).status).toBe(400)
    expect((await setDemo(99999999, { duration: '5d' })).status).toBe(404)

    const audit = await db.auditLog.findOne({ where: { tenantId: id, source: 'platform-demo' }, order: [['id', 'DESC']] })
    expect(audit).not.toBeNull()
  })

  test('only a platform admin may change the demo period', async () => {
    const res = track(await provision({ isDemo: true, demoDuration: '5d' }))
    const owner = await db.user.findByPk(res.body.owner.id)
    const denied = await setDemo(res.body.tenant.id, { duration: '60d' }, await tokenFor(owner))
    expect(denied.status).toBe(403)
  })
})

describe('an expired demo tenant cannot be used', () => {
  let res
  let owner
  let password
  let admin

  beforeAll(async () => {
    res = track(await provision({ isDemo: true, demoDuration: '14d' }))
    owner = await db.user.findByPk(res.body.owner.id)
    password = res.body.credentials.password
    admin = await mkUser('admin', res.body.outlet.id)
  })

  test('before expiry the owner logs in', async () => {
    const ok = await login(owner.userName, password)
    expect(ok.status).toBe(200)
  })

  test('after expiry login is refused with DEMO_EXPIRED', async () => {
    await expire(res.body.tenant.id)
    const denied = await login(owner.userName, password)
    expect(denied.status).toBe(403)
    expect(denied.body.code).toBe('DEMO_EXPIRED')
    expect(new Date(denied.body.demoExpiresAt).getTime()).toBeLessThan(Date.now())
  })

  test('a running session of any account of the tenant gets DEMO_EXPIRED', async () => {
    await expire(res.body.tenant.id)
    for (const user of [owner, admin]) {
      const ctx = await request(app).get('/auth/context').set('Authorization', `Bearer ${await tokenFor(user)}`)
      expect(ctx.status).toBe(403)
      expect(ctx.body.code).toBe('DEMO_EXPIRED')
    }
  })

  test('customer QR ordering for its outlet is refused', async () => {
    await expire(res.body.tenant.id)
    const menu = await request(app).get(`/order/customer-menu?store=${res.body.outlet.id}`)
    expect(menu.status).toBe(403)
    expect(menu.body.code).toBe('DEMO_EXPIRED')
    const create = await request(app).post('/order/customer-create').send({ store: res.body.outlet.id, items: [] })
    expect(create.status).toBe(403)
    expect(create.body.code).toBe('DEMO_EXPIRED')
  })

  test('platform admins are unaffected', async () => {
    await expire(res.body.tenant.id)
    const list = await request(app).get('/platform/tenants').set('Authorization', `Bearer ${platformToken}`)
    expect(list.status).toBe(200)
  })

  test('a new period restores access at once, data kept', async () => {
    await expire(res.body.tenant.id)
    expect((await setDemo(res.body.tenant.id, { duration: '14d' })).status).toBe(200)
    const ok = await login(owner.userName, password)
    expect(ok.status).toBe(200)
    expect(await db.location.count({ where: { tenantId: res.body.tenant.id } })).toBe(1)
  })
})

test('a suspended tenant keeps the generic 403 (G-15), never DEMO_EXPIRED', async () => {
  const res = track(await provision({ isDemo: false }))
  await db.tenant.update({ status: 'suspended' }, { where: { id: res.body.tenant.id } })
  const owner = await db.user.findByPk(res.body.owner.id)
  const ctx = await request(app).get('/auth/context').set('Authorization', `Bearer ${await tokenFor(owner)}`)
  expect(ctx.status).toBe(403)
  expect(ctx.body.code).toBeUndefined()
})

test('customer QR ordering stops while the tenant is suspended, and returns with it', async () => {
  const res = track(await provision({ isDemo: false }))
  const store = res.body.outlet.id
  const setStatus = (status) => db.tenant.update({ status }, { where: { id: res.body.tenant.id } })
  const menu = () => request(app).get(`/order/customer-menu?store=${store}`)
  expect((await menu()).status).toBe(200)

  await setStatus('suspended')
  const refused = [
    await menu(),
    await request(app).post('/order/customer-create').send({ store, items: [] }),
    await request(app).post('/order/customer-quote').send({ store, items: [] }),
    await request(app).post('/waiter-request/customer-create').send({ store, tableNumber: '1' })
  ]
  for (const r of refused) {
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ message: 'Outlet sedang tidak menerima pesanan', code: 'OUTLET_CLOSED' })
  }

  await setStatus('active')
  expect((await menu()).status).toBe(200)
})

test('a demo tenant without an end date never expires', async () => {
  const res = track(await provision({ isDemo: true }))
  const row = await db.tenant.findByPk(res.body.tenant.id)
  expect(row.demoExpiresAt).toBeNull()
  const owner = await db.user.findByPk(res.body.owner.id)
  const ok = await login(owner.userName, res.body.credentials.password)
  expect(ok.status).toBe(200)
})
