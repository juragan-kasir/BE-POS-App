'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-16: PATCH /platform/tenants/:id runs next to transactions that hold the
// outlet row and then write a row whose tenantId is a foreign key (KEY SHARE on
// the tenant): reset-pin's audit row, a parked cart, salon settings. With
// FOR UPDATE on the tenant the two waited for each other and one got a 500.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Uji edit usaha bersamaan'

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `con16_${uniq()}`,
    email: `con16_${uniq()}@test.com`,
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
  const key = `con16-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType,
      tenant: { code: `con16-${uniq()}`.toLowerCase(), name: 'Usaha CON16' },
      outlet: {
        name: 'Outlet CON16',
        address: 'Jl. CON16',
        timezone: 'Asia/Jakarta',
        openTime: '08:00',
        closeTime: '22:00',
        ...(businessType === 'laundry' ? { laundry: { serviceModel: 'pickup' } } : {}),
        ...(businessType === 'salon' ? { salon: { salonProfile: 'salon' } } : {})
      },
      owner: {
        fullName: 'Owner CON16',
        userName: `con16_own_${uniq()}`,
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

jest.setTimeout(60000)

// One admin per request: the platform write limiter allows 10 per minute each.
const admins = (n) => Promise.all(Array.from({ length: n }, async () => tokenFor(await mkUser('super_admin', null))))
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('edit usaha bersamaan dengan reset PIN: keduanya berhasil, tanpa deadlock', async () => {
  const p = await provision('laundry', true)
  const tokens = await admins(20)
  const statuses = []
  for (let i = 0; i < 10; i++) {
    // The delay walks through reset-pin's transaction (bcrypt holds the outlet lock).
    const [pin, edit] = await Promise.all([
      resetPin(p.tenant.id, p.outlet.id, {}, tokens[2 * i]),
      wait(15 * (i % 8)).then(() =>
        as('patch', `/platform/tenants/${p.tenant.id}`, tokens[2 * i + 1]).send({ name: `Usaha ${i}`, city: `Kota ${i}`, reason: REASON })
      )
    ])
    statuses.push([pin.status, edit.status])
  }
  expect(statuses).toEqual(Array(10).fill([200, 200]))

  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.body).toMatchObject({ name: 'Usaha 9', city: 'Kota 9' })
})

test('edit usaha paralel tetap berurutan: audit mencatat rantai lama → baru tanpa celah', async () => {
  const p = await provision('laundry')
  const tokens = await admins(8)
  const results = await Promise.all(
    tokens.map((token, i) => as('patch', `/platform/tenants/${p.tenant.id}`, token).send({ city: `Kota ${i}`, reason: REASON }))
  )
  expect(results.map((r) => r.status)).toEqual(Array(8).fill(200))

  const rows = await db.auditLog.findAll({
    where: { tenantId: p.tenant.id, action: 'update_tenant' },
    order: [['id', 'ASC']]
  })
  const chain = rows.map((r) => [r.oldValues.city, r.newValues.city])
  expect(chain).toHaveLength(8)
  const next = new Map(chain)
  let city = null
  for (let i = 0; i < 8; i++) city = next.get(city)
  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.body.city).toBe(city)
})
