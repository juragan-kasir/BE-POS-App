'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// VC-01 G1: POST /platform/tenants/provision — atomic tenant + outlet + owner
// + tenant_admin membership, audited, replayable via Idempotency-Key without
// ever persisting the one-time credential. Real Postgres test DB; G1_
// fixtures removed in afterAll.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'g1'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [], stores: [], keys: [] }
let platformUser
let platformToken
let boundSuperToken
let homeTenant
let homeStore

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `${P}_u_${uniq()}`,
    email: `${P}_${uniq()}@test.com`,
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

const provision = (body, key) =>
  request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send(body)

const basePayload = (businessType = 'fnb', patch = {}) => {
  const payload = {
    businessType,
    tenant: { code: `${P}-${businessType}-${uniq()}`.toLowerCase(), name: 'G1 Tenant', city: 'Bandung', phone: '0812', isDemo: true },
    outlet: { name: 'Outlet G1', address: 'Jl. G1', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '22:00' },
    owner: { fullName: 'Owner G1', userName: `${P}_own_${uniq()}`, phone: '08132345678', email: `${P}_${uniq()}@test.com`, withOwnerPin: false }
  }
  return { ...payload, ...patch }
}

const track = (res) => {
  if (res.body?.tenant?.id) {
    created.tenants.push(res.body.tenant.id)
    created.users.push(res.body.owner.id)
    created.stores.push(res.body.outlet.id)
  }
}

beforeAll(async () => {
  homeTenant = await db.tenant.create({ code: `${P}-home-${uniq()}`, name: 'G1 Home' })
  created.tenants.push(homeTenant.id)
  homeStore = await db.location.create({ name: `G1_STORE_${uniq()}`, status: 'draft', tenantId: homeTenant.id })
  created.stores.push(homeStore.id)

  platformUser = await mkUser('super_admin', null)
  platformToken = await tokenFor(platformUser)
  boundSuperToken = await tokenFor(await mkUser('super_admin', homeStore.id))
})

afterAll(async () => {
  if (created.keys.length) {
    await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  }
  if (created.users.length) {
    await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
    await db.authorizationContextSession.destroy({ where: { userId: created.users } })
    await db.user.destroy({ where: { id: created.users }, force: true })
  }
  if (created.tenants.length) {
    await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  }
})

describe('authorization — platform only', () => {
  test('a store-bound super_admin is refused', async () => {
    const res = await request(app)
      .post('/platform/tenants/provision')
      .set('Authorization', `Bearer ${boundSuperToken}`)
      .set('Idempotency-Key', `k-${uniq()}`)
      .send(basePayload())
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('PLATFORM_ONLY')
  })

  test('an anonymous caller is refused', async () => {
    const res = await request(app).post('/platform/tenants/provision').send(basePayload())
    expect(res.status).toBe(401)
  })
})

describe('POST /platform/tenants/provision', () => {
  test('provisions tenant + outlet + owner + tenant_admin membership atomically', async () => {
    const body = basePayload('fnb')
    const key = `${P}-ok-${uniq()}`
    created.keys.push(key)
    const res = await provision(body, key)
    track(res)

    expect(res.status).toBe(201)
    expect(res.body.credentials.password).toHaveLength(12)
    expect(res.body.credentials.ownerPin).toBeNull()
    expect(res.body.credentialsShown).toBe(true)
    expect(res.body.appUrl).toMatch(/^https:\/\//)

    const tenant = await db.tenant.findByPk(res.body.tenant.id)
    expect(tenant).toMatchObject({ code: body.tenant.code, name: body.tenant.name, businessType: 'fnb', isDemo: true, status: 'active' })
    expect(tenant.ownerId).toBe(res.body.owner.id)

    const outlet = await db.location.findByPk(res.body.outlet.id)
    expect(outlet).toMatchObject({ name: body.outlet.name, businessType: 'fnb', tenantId: tenant.id })
    expect(outlet.getDataValue('openingHours')).toHaveLength(7)

    const owner = await db.user.scope('withCredentials').findByPk(res.body.owner.id)
    expect(owner).toMatchObject({ roleType: 'super_admin', store: outlet.id, userName: body.owner.userName })
    expect(owner.password).toMatch(/^\$2[aby]\$/)

    const membership = await db.tenantMembership.findOne({ where: { userId: owner.id, tenantId: tenant.id } })
    expect(membership).toMatchObject({ role: 'tenant_admin', status: 'ACTIVE' })

    const audits = await db.auditLog.findAll({ where: { entity: 'tenant', entityId: tenant.id } })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ action: 'create', userId: platformUser.id, tenantId: tenant.id })
  })

  test('a repeated Idempotency-Key replays ids without credentials', async () => {
    const body = basePayload('retail')
    const key = `${P}-replay-${uniq()}`
    created.keys.push(key)
    const first = await provision(body, key)
    track(first)
    const second = await provision(body, key)

    expect(first.status).toBe(201)
    expect(second.status).toBe(200)
    expect(second.body.tenant.id).toBe(first.body.tenant.id)
    expect(second.body.credentialsShown).toBe(true)
    expect(second.body.credentials).toBeUndefined()
    expect(await db.tenant.count({ where: { code: body.tenant.code } })).toBe(1)
    expect(await db.tenantMembership.count({ where: { tenantId: first.body.tenant.id } })).toBe(1)
  })

  test('same Idempotency-Key + different payload is IDEMPOTENCY_MISMATCH', async () => {
    const body = basePayload('retail')
    const key = `${P}-mismatch-${uniq()}`
    created.keys.push(key)
    const first = await provision(body, key)
    track(first)
    const changed = basePayload('retail', { owner: { ...body.owner, fullName: 'Other Name' } })
    const res = await provision(changed, key)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('IDEMPOTENCY_MISMATCH')
  })

  test('duplicate tenant code is TENANT_CODE_TAKEN', async () => {
    const body = basePayload('fnb')
    const key1 = `${P}-dup-${uniq()}`
    created.keys.push(key1)
    const first = await provision(body, key1)
    track(first)
    const key2 = `${P}-dup2-${uniq()}`
    created.keys.push(key2)
    const res = await provision(basePayload('fnb', { tenant: body.tenant }), key2)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('TENANT_CODE_TAKEN')
    expect(res.body.field).toBe('tenant.code')
  })

  test('duplicate username is USERNAME_TAKEN', async () => {
    const body = basePayload('fnb')
    const key1 = `${P}-dupu-${uniq()}`
    created.keys.push(key1)
    const first = await provision(body, key1)
    track(first)
    const key2 = `${P}-dupu2-${uniq()}`
    created.keys.push(key2)
    const res = await provision(basePayload('fnb', { owner: { ...body.owner } }), key2)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('USERNAME_TAKEN')
    expect(res.body.field).toBe('owner.userName')
  })

  test('laundry maps pickup -> full and stores a hashed owner PIN', async () => {
    const body = basePayload('laundry', {
      outlet: { name: 'Laundry G1', timezone: 'Asia/Jakarta', openTime: '07:00', closeTime: '21:00', laundry: { serviceModel: 'pickup' } },
      owner: { fullName: 'Owner Laundry', userName: `${P}_l_${uniq()}`, email: `${P}_l_${uniq()}@test.com`, withOwnerPin: true }
    })
    const key = `${P}-laundry-${uniq()}`
    created.keys.push(key)
    const res = await provision(body, key)
    track(res)

    expect(res.status).toBe(201)
    expect(res.body.credentials.ownerPin).toMatch(/^\d{6}$/)
    const outlet = await db.location.findByPk(res.body.outlet.id)
    const stored = outlet.getDataValue('laundrySettings')
    expect(stored.serviceModel).toBe('full')
    expect(stored.ownerPinHash).toMatch(/^\$2[aby]\$/)
  })

  test('salon stores salonProfile on tenant and outlet', async () => {
    const body = basePayload('salon', {
      outlet: { name: 'Salon G1', timezone: 'Asia/Jakarta', openTime: '09:00', closeTime: '20:00', salon: { salonProfile: 'barbershop' } },
      owner: { fullName: 'Owner Salon', userName: `${P}_s_${uniq()}`, email: `${P}_s_${uniq()}@test.com`, withOwnerPin: false }
    })
    const key = `${P}-salon-${uniq()}`
    created.keys.push(key)
    const res = await provision(body, key)
    track(res)

    expect(res.status).toBe(201)
    const tenant = await db.tenant.findByPk(res.body.tenant.id)
    expect(tenant.salonSettings.salonProfile).toBe('barbershop')
    const outlet = await db.location.findByPk(res.body.outlet.id)
    expect(outlet.getDataValue('salonSettings').salonProfile).toBe('barbershop')
  })

  test('validation failure is VALIDATION_FAILED (businessType required)', async () => {
    const body = basePayload()
    delete body.businessType
    const res = await provision(body, `${P}-inv-${uniq()}`)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
  })

  test('a laundry request without serviceModel is VALIDATION_FAILED', async () => {
    const res = await provision(basePayload('laundry'), `${P}-invl-${uniq()}`)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
  })

  test('a missing Idempotency-Key is 422', async () => {
    const res = await request(app)
      .post('/platform/tenants/provision')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(basePayload())
    expect(res.status).toBe(422)
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
  })
})
