'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// Booking P1 (DR-32 / DR-BKG-01, -03, -14): `booking` is a business type the
// Console can provision, and GET /booking/context serves FE-BOOKING-App's
// `AuthContext` contract for a booking tenant only.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { appUrlFor } = require('../utils/appUrl')
const { BOOKING_PERMISSIONS } = require('../utils/bookingCapabilities')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }

let platformToken
let provisioned
let ownerToken

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `bkg1_${uniq()}`,
    email: `bkg1_${uniq()}@test.com`,
    roleType,
    store,
    status: 'active'
  })
  created.users.push(user.id)
  return user
}
const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const provision = (businessType, extraOutlet = {}) => {
  const key = `bkg1-${uniq()}`
  created.keys.push(key)
  return request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType,
      tenant: { code: `bkg1-${businessType}-${uniq()}`.toLowerCase(), name: `Usaha ${businessType}` },
      outlet: { name: 'Outlet Utama', address: 'Jl. Booking 1', timezone: 'Asia/Makassar', openTime: '08:00', closeTime: '20:00', ...extraOutlet },
      owner: { fullName: 'Owner Booking', userName: `bkg1_own_${uniq()}` }
    })
}

const track = (res) => {
  if (res.body?.tenant?.id) {
    created.tenants.push(res.body.tenant.id)
    created.users.push(res.body.owner.id)
  }
}

beforeAll(async () => {
  platformToken = await tokenFor(await mkUser('super_admin', null))
  const res = await provision('booking')
  track(res)
  provisioned = res
  const owner = await db.user.findByPk(res.body.owner?.id)
  if (owner) ownerToken = await tokenFor(owner)
})

afterAll(async () => {
  if (created.keys.length) {
    await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  }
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

describe('provisioning a booking business', () => {
  test('the Console can provision businessType booking', async () => {
    expect(provisioned.status).toBe(201)
    expect(provisioned.body.tenant.businessType).toBe('booking')
    expect(provisioned.body.outlet.businessType).toBe('booking')
    expect(provisioned.body.appUrl).toBe('https://fe-booking-app-three.vercel.app/login')
  })

  test('the platform list filters by businessType=booking', async () => {
    const res = await request(app)
      .get('/platform/tenants?businessType=booking&pageSize=100')
      .set('Authorization', `Bearer ${platformToken}`)
    expect(res.status).toBe(200)
    const rows = res.body.rows || res.body.data?.rows || res.body.items || []
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.businessType === 'booking')).toBe(true)
  })

  test('APP_URL_BOOKING overrides the booking app URL', () => {
    process.env.APP_URL_BOOKING = 'https://booking.example.test'
    expect(appUrlFor('booking')).toBe('https://booking.example.test')
    delete process.env.APP_URL_BOOKING
  })
})

describe('GET /booking/context', () => {
  test('owner gets the FE-BOOKING-App AuthContext', async () => {
    const res = await request(app).get('/booking/context').set('Authorization', `Bearer ${ownerToken}`)
    expect(res.status).toBe(200)
    const outletId = String(provisioned.body.outlet.id)
    expect(res.body.user).toEqual({
      id: String(provisioned.body.owner.id),
      name: 'Owner Booking',
      username: provisioned.body.owner.userName,
      mustChangePassword: true,
      role: 'owner',
      storeIds: [outletId]
    })
    expect(res.body.tenant).toEqual({
      id: String(provisioned.body.tenant.id),
      name: 'Usaha booking',
      profile: 'mixed',
      settings: { dpPercentDefault: 30, cancelCutoffHours: 72, holdHours: 24, currency: 'IDR' }
    })
    expect(res.body.permissions).toEqual([...BOOKING_PERMISSIONS])
    expect(res.body.stores).toEqual([
      {
        id: outletId,
        name: 'Outlet Utama',
        address: 'Jl. Booking 1',
        phone: '',
        timezone: 'Asia/Makassar',
        openTime: '08:00',
        closeTime: '20:00',
        active: true
      }
    ])
  })

  test('an admin of the outlet gets no refund / settings / outlet permissions', async () => {
    const admin = await mkUser('admin', provisioned.body.outlet.id)
    const res = await request(app).get('/booking/context').set('Authorization', `Bearer ${await tokenFor(admin)}`)
    expect(res.status).toBe(200)
    expect(res.body.user.role).toBe('admin')
    expect(res.body.permissions).toContain('booking.manage')
    expect(res.body.permissions).not.toContain('booking.refund')
    expect(res.body.permissions).not.toContain('settings.manage')
    expect(res.body.permissions).not.toContain('outlet.manage')
  })

  test('staff only reads bookings and resources', async () => {
    const staff = await mkUser('user', provisioned.body.outlet.id)
    const res = await request(app).get('/booking/context').set('Authorization', `Bearer ${await tokenFor(staff)}`)
    expect(res.status).toBe(200)
    expect(res.body.user.role).toBe('staff')
    expect(res.body.permissions).toEqual(['resource.read', 'booking.read'])
  })

  test('a salon owner is refused with NOT_BOOKING_STORE', async () => {
    const salon = await provision('salon', { salon: { salonProfile: 'salon' } })
    track(salon)
    expect(salon.status).toBe(201)
    const salonOwner = await db.user.findByPk(salon.body.owner.id)
    const res = await request(app).get('/booking/context').set('Authorization', `Bearer ${await tokenFor(salonOwner)}`)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('NOT_BOOKING_STORE')
  })

  test('an anonymous caller is refused', async () => {
    const res = await request(app).get('/booking/context')
    expect(res.status).toBe(401)
  })
})
