'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// The Console registers a tenant and its owners only; the outlets are added
// afterwards by an owner (in their app) or from the Console.
const request = require('supertest')
const app = require('../api/index')
const db = require('../db/models')
const { signSessionToken } = require('../test-helpers/authSession')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const REASON = 'Uji tanpa outlet'
const tenants = []
let platformUser
let platform

const as = (token) => ({
  get: (url) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url, body, headers = {}) => request(app).post(url).set('Authorization', `Bearer ${token}`).set(headers).send(body)
})
const person = () => ({ fullName: 'Owner Uji', userName: `pto_${uniq()}` })
const payload = (businessType, extra = {}) => ({
  businessType,
  tenant: { code: `pto-${uniq()}`, name: 'Usaha Tanpa Outlet' },
  owner: person(),
  ...extra
})
const register = async (body, key = `pto-${uniq()}`) => {
  const res = await platform.post('/platform/tenants/provision', body, { 'Idempotency-Key': key })
  if (res.body?.tenant?.id) tenants.push(res.body.tenant.id)
  return res
}
const login = (userName, password) => request(app).post('/auth/login').send({ userName, password })
const signedIn = async (userName, password) => {
  const res = await login(userName, password)
  expect(res.status).toBe(200)
  return as(res.body.token)
}
const account = (id) => db.user.findByPk(id)
const expectWaiting = async (id) => expect(await account(id)).toMatchObject({ roleType: 'admin', store: null })
const expectBound = async (id, store) => expect(await account(id)).toMatchObject({ roleType: 'super_admin', store })

const ownerV2 = process.env.AUTHZ_OWNER_V2
afterEach(() => {
  if (ownerV2 === undefined) delete process.env.AUTHZ_OWNER_V2
  else process.env.AUTHZ_OWNER_V2 = ownerV2
})

beforeAll(async () => {
  platformUser = await db.user.create({ userName: `pto_sa_${uniq()}`, email: `pto_${uniq()}@test.com`, roleType: 'super_admin', userType: 'admin', store: null, status: 'active' })
  platform = as(await signSessionToken({ id: platformUser.id, userName: platformUser.userName, roleType: 'super_admin', store: null }, JWT_SECRET))
})

afterAll(async () => {
  const members = await db.tenantMembership.findAll({ where: { tenantId: tenants }, attributes: ['userId'], raw: true })
  const users = [platformUser.id, ...members.map((m) => m.userId)]
  await db.provisioningIdempotency.destroy({ where: { tenantId: tenants }, force: true })
  await db.tenantMembership.destroy({ where: { userId: users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: users } })
  await db.tenant.update({ ownerId: null }, { where: { id: tenants } })
  await db.user.destroy({ where: { id: users }, force: true })
  await db.location.destroy({ where: { tenantId: tenants }, force: true })
  await db.auditLog.destroy({ where: { tenantId: tenants }, force: true, __auditMaintenance: true })
  await db.tenant.destroy({ where: { id: tenants }, force: true })
})

test('registers the tenant and its owners, no outlet, and never a platform admin', async () => {
  const body = payload('fnb', { coOwners: [person()] })
  const key = `pto-${uniq()}`
  const res = await register(body, key)
  expect(res.status).toBe(201)
  expect(res.body.outlet).toBeNull()
  expect(res.body.tenant.outletCount).toBe(0)
  expect(await db.location.count({ where: { tenantId: res.body.tenant.id } })).toBe(0)
  await expectWaiting(res.body.owner.id)
  await expectWaiting(res.body.coOwners[0].id)

  const owner = await signedIn(body.owner.userName, res.body.credentials.password)
  const ctx = (await owner.get('/auth/context')).body.data.context
  expect(ctx.isPlatformAdmin).not.toBe(true)
  expect(Number(ctx.activeTenantId)).toBe(res.body.tenant.id)
  expect((await owner.get('/platform/tenants')).status).toBe(403)

  const replay = await register(body, key)
  expect(replay.status).toBe(200)
  expect(replay.body.outlet).toBeNull()
  expect(replay.body.tenant.id).toBe(res.body.tenant.id)

  const detail = await platform.get(`/platform/tenants/${res.body.tenant.id}`)
  expect(detail.status).toBe(200)
  expect(detail.body).toMatchObject({ outletCount: 0, ownerCount: 2, outlets: [] })
})

test.each([false, true])('the first outlet an owner makes becomes the home outlet of every owner (AUTHZ_OWNER_V2=%s)', async (v2) => {
  process.env.AUTHZ_OWNER_V2 = String(v2)
  const body = payload('fnb', { coOwners: [person()] })
  const res = await register(body)
  const owner = await signedIn(body.owner.userName, res.body.credentials.password)
  expect((await owner.get('/location/generate-id')).status).toBe(200)
  const made = await owner.post('/location/add-new-location', { name: `PTO ${uniq()}`, status: 'active', timezone: 'Asia/Jakarta' })
  expect(made.status).toBe(201)
  expect(made.body.data.ownerBound).toBe(true)
  const id = Number(made.body.data.id)
  await expectBound(res.body.owner.id, id)
  await expectBound(res.body.coOwners[0].id, id)
})

test('an outlet added from the Console opens the app for waiting owners; a second one moves nobody', async () => {
  const res = await register(payload('retail'))
  const id = res.body.tenant.id
  const added = await platform.post(`/platform/tenants/${id}/owners`, { ...person(), reason: REASON })
  expect(added.status).toBe(201)
  await expectWaiting(added.body.owner.id)

  const outlet = (name) => ({ name: `${name} ${uniq()}`, timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '21:00', reason: REASON })
  const first = await platform.post(`/platform/tenants/${id}/outlets`, outlet('Pusat'))
  expect(first.status).toBe(201)
  expect((await platform.post(`/platform/tenants/${id}/outlets`, outlet('Cabang'))).status).toBe(201)
  await expectBound(res.body.owner.id, first.body.id)
  await expectBound(added.body.owner.id, first.body.id)
})

describe.each([
  ['salon', '/salon', { name: 'Salon Uji', address: 'Jl. Uji 1', phone: '0812000111', timezone: 'Asia/Jakarta', openTime: '09:00', closeTime: '20:00', active: true }],
  ['bakery', '/bakery', { name: 'Bakery Uji', address: null, phone: null, timezone: 'Asia/Jakarta', active: true }]
])('%s', (type, base, store) => {
  test('every owner starts at the setup step and can make the first outlet', async () => {
    const co = person()
    const body = payload(type, { coOwners: [co] })
    const res = await register(body)
    expect(res.status).toBe(201)
    const second = await signedIn(co.userName, res.body.credentials.coOwners[0].password)
    const before = await second.get(`${base}/context`)
    expect(before.status).toBe(200)
    expect(before.body).toMatchObject({ canonicalRole: 'owner', onboardingRequired: true, stores: [] })

    const made = await second.post(`${base}/stores`, { ...store, name: `${store.name} ${uniq()}` })
    expect(made.status).toBe(201)
    await expectBound(res.body.owner.id, Number(made.body.id))
    await expectBound(res.body.coOwners[0].id, Number(made.body.id))
    expect((await second.get(`${base}/context`)).body).toMatchObject({ canonicalRole: 'owner', onboardingRequired: false })
  })
})

test('a store-less admin who owns nothing stays outside', async () => {
  const user = await db.user.create({ userName: `pto_x_${uniq()}`, email: `pto_${uniq()}@test.com`, roleType: 'admin', userType: 'admin', store: null, status: 'active' })
  const nobody = as(await signSessionToken({ id: user.id, userName: user.userName, roleType: 'admin', store: null }, JWT_SECRET))
  expect((await nobody.get('/salon/context')).status).toBe(403)
  expect((await nobody.get('/bakery/context')).status).toBe(403)
  expect((await nobody.get('/location/generate-id')).status).toBe(403)
  await db.authorizationContextSession.destroy({ where: { userId: user.id } })
  await db.user.destroy({ where: { id: user.id }, force: true })
})

test('demo end, suspension and the owner PIN rule hold without an outlet', async () => {
  const body = payload('laundry', { tenant: { code: `pto-${uniq()}`, name: 'Demo', isDemo: true, demoDuration: '5d' } })
  const res = await register(body)
  expect(res.status).toBe(201)
  const { userName } = body.owner
  const { password } = res.body.credentials
  await db.tenant.update({ demoExpiresAt: new Date(Date.now() - 1000) }, { where: { id: res.body.tenant.id } })
  expect((await login(userName, password)).body.code).toBe('DEMO_EXPIRED')

  await db.tenant.update({ demoExpiresAt: null, isDemo: false }, { where: { id: res.body.tenant.id } })
  const owner = await signedIn(userName, password)
  await db.tenant.update({ status: 'suspended' }, { where: { id: res.body.tenant.id } })
  expect((await owner.get('/auth/context')).status).toBe(403)

  const pin = await register(payload('laundry', { owner: { ...person(), withOwnerPin: true } }))
  expect(pin.status).toBe(400)
  expect(pin.body.details.issues[0].path).toBe('owner.withOwnerPin')
})
