'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-5: POST /platform/tenants/:id/outlets — add an outlet to an existing
// tenant (outlet shape from provisioning + mandatory reason), audited as
// create_outlet, and the tenant's owners keep access to the new outlet.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Outlet baru di kota lain'

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `con5_${uniq()}`,
    email: `con5_${uniq()}@test.com`,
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

const provision = async (businessType = 'fnb') => {
  const key = `con5-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType,
      tenant: { code: `con5-${uniq()}`.toLowerCase(), name: 'Usaha CON5' },
      outlet: {
        name: 'Outlet CON5',
        address: 'Jl. CON5',
        timezone: 'Asia/Jakarta',
        openTime: '08:00',
        closeTime: '22:00',
        ...(businessType === 'laundry' ? { laundry: { serviceModel: 'pickup' } } : {}),
        ...(businessType === 'salon' ? { salon: { salonProfile: 'salon' } } : {})
      },
      owner: {
        fullName: 'Owner CON5',
        userName: `con5_own_${uniq()}`,
        phone: '08132345678',
        withOwnerPin: businessType === 'laundry' || businessType === 'salon'
      }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return res.body
}

const as = (method, path, token = platformToken) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`)

const outletBody = (extra = {}) => ({
  name: 'Cabang Dua',
  address: 'Jl. Dua No. 2',
  timezone: 'Asia/Jakarta',
  openTime: '09:00',
  closeTime: '20:00',
  reason: REASON,
  ...extra
})

test('POST outlets membuat outlet fnb, bentuk TenantOutlet, audit create_outlet, owner tetap bisa akses', async () => {
  const p = await provision('fnb')
  const res = await as('post', `/platform/tenants/${p.tenant.id}/outlets`).send(outletBody())
  expect(res.status).toBe(201)
  expect(res.body).toEqual({
    id: expect.any(Number),
    name: 'Cabang Dua',
    businessType: 'fnb',
    status: 'active',
    address: 'Jl. Dua No. 2',
    timezone: 'Asia/Jakarta',
    openTime: '09:00',
    closeTime: '20:00',
    hasOwnerPin: false
  })

  const loc = await db.location.findByPk(res.body.id)
  expect(loc.tenantId).toBe(p.tenant.id)
  expect(Array.isArray(loc.openingHours)).toBe(true)
  expect(loc.openingHours).toHaveLength(7)
  expect(loc.openingHours.every((d) => d.open === '09:00' && d.close === '20:00' && d.isOpen === true)).toBe(true)

  const detail = await as('get', `/platform/tenants/${p.tenant.id}`)
  expect(detail.status).toBe(200)
  expect(detail.body.outlets.map((o) => o.id)).toEqual([p.outlet.id, res.body.id])

  const rows = await db.auditLog.findAll({
    where: { tenantId: p.tenant.id, action: 'create_outlet' },
    order: [['id', 'ASC']]
  })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    source: 'platform-console',
    reason: REASON,
    userName: platformUser.userName,
    entityId: res.body.id
  })

  // The tenant's owner (tenant_admin) sees the new outlet without extra grants.
  const login = await request(app)
    .post('/auth/login')
    .send({ userName: p.owner.userName, password: p.credentials.password })
  expect(login.status).toBe(200)
  const ownerStores = await request(app)
    .get('/location/store-configuration')
    .set('Authorization', `Bearer ${login.body.token}`)
  expect(ownerStores.status).toBe(200)
  expect(JSON.stringify(ownerStores.body)).toContain('Cabang Dua')
})

test('outlet laundry/salon memakai pengaturan vertikal tenant; layanan wajib diisi', async () => {
  const laundry = await provision('laundry')
  const missing = await as('post', `/platform/tenants/${laundry.tenant.id}/outlets`).send(outletBody())
  expect(missing.status).toBe(400)
  expect(JSON.stringify(missing.body)).toMatch(/laundry/i)

  const okLaundry = await as('post', `/platform/tenants/${laundry.tenant.id}/outlets`).send(
    outletBody({ laundry: { serviceModel: 'pickup' } })
  )
  expect(okLaundry.status).toBe(201)
  expect(okLaundry.body.businessType).toBe('laundry')
  const loc = await db.location.findByPk(okLaundry.body.id)
  expect(loc.laundrySettings).toMatchObject({ serviceModel: 'full' })
  expect(okLaundry.body.hasOwnerPin).toBe(false)

  const salon = await provision('salon')
  const missingSalon = await as('post', `/platform/tenants/${salon.tenant.id}/outlets`).send(outletBody())
  expect(missingSalon.status).toBe(400)
  expect(JSON.stringify(missingSalon.body)).toMatch(/salon/i)

  const okSalon = await as('post', `/platform/tenants/${salon.tenant.id}/outlets`).send(
    outletBody({ salon: { salonProfile: 'barbershop' } })
  )
  expect(okSalon.status).toBe(201)
  const salonLoc = await db.location.findByPk(okSalon.body.id)
  expect(salonLoc.salonSettings).toMatchObject({ salonProfile: 'barbershop' })
})

test('validasi: reason wajib, nama/jam valid, tenant nonaktif 409, non-platform 403', async () => {
  const p = await provision('fnb')
  const noReason = await as('post', `/platform/tenants/${p.tenant.id}/outlets`).send(outletBody({ reason: undefined }))
  expect(noReason.status).toBe(400)
  const shortReason = await as('post', `/platform/tenants/${p.tenant.id}/outlets`).send(outletBody({ reason: 'abc' }))
  expect(shortReason.status).toBe(400)
  const badTime = await as('post', `/platform/tenants/${p.tenant.id}/outlets`).send(outletBody({ openTime: '25:00' }))
  expect(badTime.status).toBe(400)
  const noName = await as('post', `/platform/tenants/${p.tenant.id}/outlets`).send(outletBody({ name: '' }))
  expect(noName.status).toBe(400)
  const missingTenant = await as('post', '/platform/tenants/99999999/outlets').send(outletBody())
  expect(missingTenant.status).toBe(404)

  await db.tenant.update({ status: 'suspended' }, { where: { id: p.tenant.id } })
  const inactive = await as('post', `/platform/tenants/${p.tenant.id}/outlets`).send(outletBody())
  expect(inactive.status).toBe(409)
  expect(inactive.body.code).toBe('INVALID_STATE')

  const plain = await mkUser('admin', null)
  const forbidden = await as('post', `/platform/tenants/${p.tenant.id}/outlets`, await tokenFor(plain)).send(outletBody())
  expect(forbidden.status).toBe(403)
})
