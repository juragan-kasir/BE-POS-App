'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BR-PLT-013: POST /platform/tenants/provision accepts up to 4 extra owners.
// All accounts are created in the provisioning transaction or none is.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { normalizePayload } = require('../api/service/tenantProvisioningService')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'cown'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [], keys: [] }
let platformUser
let platformToken

const person = (patch = {}) => ({ fullName: 'Owner Cown', userName: `${P}_${uniq()}`, email: `${P}_${uniq()}@test.com`, phone: '08132345678', ...patch })

const payload = (patch = {}) => ({
  businessType: 'fnb',
  tenant: { code: `${P}-${uniq()}`, name: 'Usaha Kongsi' },
  outlet: { name: 'Outlet Utama', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '21:00' },
  owner: person(),
  ...patch
})

const provision = async (body, key = `${P}-${uniq()}`) => {
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send(body)
  if (res.body?.tenant?.id) {
    created.tenants.push(res.body.tenant.id)
    created.users.push(res.body.owner.id, ...(res.body.coOwners || []).map((o) => o.id))
  }
  return res
}

const expectNothingCreated = async (body) => {
  expect(await db.tenant.count({ where: { code: body.tenant.code }, paranoid: false })).toBe(0)
  expect(await db.user.count({ where: { userName: body.owner.userName }, paranoid: false })).toBe(0)
}

beforeAll(async () => {
  platformUser = await db.user.create({
    userName: `${P}_plat_${uniq()}`,
    email: `${P}_plat_${uniq()}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  created.users.push(platformUser.id)
  platformToken = await signSessionToken(
    { id: platformUser.id, userName: platformUser.userName, roleType: 'super_admin', store: null },
    JWT_SECRET
  )
})

afterAll(async () => {
  await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  if (created.tenants.length) await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.tenants.length) {
    await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  }
  await db.sequelize.close()
})

describe('provisioning with extra owners (BR-PLT-013)', () => {
  test('creates every owner with an own password, in the order sent', async () => {
    const coOwners = [person({ fullName: 'Zaki' }), person({ fullName: 'Ani', email: '', phone: '' })]
    const res = await provision(payload({ coOwners }))

    expect(res.status).toBe(201)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body.coOwners.map((o) => [o.fullName, o.userName])).toEqual(coOwners.map((o) => [o.fullName, o.userName]))
    expect(res.body.credentials.coOwners.map((c) => c.userName)).toEqual(coOwners.map((o) => o.userName))
    const passwords = [res.body.credentials.password, ...res.body.credentials.coOwners.map((c) => c.password)]
    expect(new Set(passwords).size).toBe(3)

    const memberships = await db.tenantMembership.findAll({ where: { tenantId: res.body.tenant.id } })
    expect(memberships).toHaveLength(3)
    expect(memberships.every((m) => m.role === 'tenant_admin' && m.status === 'ACTIVE')).toBe(true)
    expect((await db.tenant.findByPk(res.body.tenant.id)).ownerId).toBe(res.body.owner.id)

    // The password shown for an extra owner really opens that account.
    const login = await request(app)
      .post('/auth/login')
      .send({ userName: coOwners[1].userName, password: res.body.credentials.coOwners[1].password })
    expect(login.status).toBe(200)

    const audits = await db.auditLog.findAll({ where: { tenantId: res.body.tenant.id, action: 'add_owner' } })
    expect(audits.map((a) => Number(a.entityId)).sort()).toEqual(res.body.coOwners.map((o) => Number(o.id)).sort())
    for (const password of passwords) expect(JSON.stringify(audits)).not.toContain(password)
  })

  test('a replay lists the extra owners without passwords', async () => {
    const body = payload({ coOwners: [person(), person()] })
    const key = `${P}-replay-${uniq()}`
    const first = await provision(body, key)
    const second = await provision(body, key)
    expect(second.status).toBe(200)
    expect(second.body.coOwners).toHaveLength(2)
    expect(second.body.coOwners).toEqual(first.body.coOwners)
    expect(second.body.credentials).toBeUndefined()
  })

  test('a taken username or email points at that owner and creates nothing', async () => {
    const taken = await provision(payload({ coOwners: [person()] }))
    const other = await db.user.findByPk(taken.body.coOwners[0].id)

    const byName = payload({ coOwners: [person(), person({ userName: other.userName.toUpperCase() })] })
    const nameRes = await provision(byName)
    expect(nameRes.status).toBe(409)
    expect(nameRes.body).toMatchObject({ code: 'USERNAME_TAKEN', field: 'coOwners.1.userName' })
    await expectNothingCreated(byName)

    const byEmail = payload({ coOwners: [person({ email: other.email })] })
    const emailRes = await provision(byEmail)
    expect(emailRes.status).toBe(409)
    expect(emailRes.body).toMatchObject({ code: 'EMAIL_TAKEN', field: 'coOwners.0.email' })
    await expectNothingCreated(byEmail)
  })

  test('refuses more than 4 extra owners and duplicates inside the form', async () => {
    const tooMany = await provision(payload({ coOwners: Array.from({ length: 5 }, () => person()) }))
    expect(tooMany.status).toBe(400)
    expect(tooMany.body.details.issues[0].path).toBe('coOwners')

    const owner = person()
    const sameName = await provision(payload({ owner, coOwners: [person({ userName: owner.userName.toUpperCase() })] }))
    expect(sameName.status).toBe(400)
    expect(sameName.body.details.issues[0].path).toBe('coOwners.0.userName')

    const sameEmail = await provision(payload({ owner, coOwners: [person({ email: owner.email.toUpperCase() })] }))
    expect(sameEmail.status).toBe(400)
    expect(sameEmail.body.details.issues[0].path).toBe('coOwners.0.email')
  })

  test('racing requests that share usernames in crossed order never return 5xx', async () => {
    const a = `${P}_a_${uniq()}`
    const b = `${P}_b_${uniq()}`
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        const [first, second] = i % 2 ? [a, b] : [b, a]
        return provision(payload({ owner: person({ userName: first }), coOwners: [person({ userName: second })] }))
      })
    )
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409])
    for (const res of results.filter((r) => r.status === 409)) expect(res.body.code).toBe('USERNAME_TAKEN')
    expect(await db.user.count({ where: { userName: [a, b] }, paranoid: false })).toBe(2)
  })

  test('without extra owners the payload hash input is unchanged', () => {
    const body = payload()
    expect(normalizePayload({ ...body, coOwners: [] })).toEqual(normalizePayload(body))
    expect(normalizePayload(body)).not.toHaveProperty('coOwners')
  })
})
