process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// A cashier could file overtime but got a 403 reading or cancelling it, and
// any other staff account read the whole outlet's overtime without ?mine=1.
describe('staff see and cancel their own overtime', () => {
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  const people = {}
  const tokens = {}
  const requests = {}
  let tenant
  let store
  let shift

  const call = (who, method, url) =>
    request(app)[method](url).set('Authorization', `Bearer ${tokens[who]}`)
  const ids = (res) => res.body.data.map((row) => row.id).sort()

  beforeAll(async () => {
    tenant = await db.tenant.create({ code: `ot-${stamp}`, name: 'Overtime Tenant' })
    const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
    store = await db.location.create({
      id: Number(rows[0].id),
      name: `OT_${stamp}`,
      status: 'active',
      phoneNumber: '081234567890',
      email: `ot_${stamp}@test.com`,
      tenantId: tenant.id
    })
    for (const roleType of ['admin', 'kasir', 'user']) {
      const user = await db.user.create({
        userName: `ot_${roleType}_${stamp}`,
        email: `ot_${roleType}_${stamp}@test.com`,
        roleType,
        userType: roleType === 'admin' ? 'admin' : 'user',
        store: store.id,
        status: 'active'
      })
      people[roleType] = user
      tokens[roleType] = await signSessionToken(
        { id: user.id, userName: user.userName, roleType, store: store.id },
        JWT_SECRET
      )
    }
    shift = await db.shift.create({ store: store.id, name: `OT_${stamp}`, startTime: '09:00', endTime: '17:00', karyawan: [], status: 'active' })
    for (const who of ['kasir', 'user']) {
      requests[who] = await db.overtime.create({
        store: store.id,
        shift_id: shift.id,
        employee_id: people[who].id,
        date: '2026-12-28',
        start_time: '17:00',
        end_time: '19:00',
        duration_hours: 2,
        status: 'pending'
      })
    }
  })

  afterAll(async () => {
    await db.overtime.destroy({ where: { store: store.id }, force: true })
    await db.shift.destroy({ where: { store: store.id }, force: true }).catch(() => {})
    await db.user.destroy({ where: { store: store.id }, force: true }).catch(() => {})
    await db.location.destroy({ where: { id: store.id }, force: true }).catch(() => {})
    await db.tenant.destroy({ where: { id: tenant.id }, force: true }).catch(() => {})
  })

  test('staff read only their own requests, the manager reads them all', async () => {
    for (const who of ['kasir', 'user']) {
      const res = await call(who, 'get', '/overtime/get-overtime')
      expect(res.status).toBe(200)
      expect(ids(res)).toEqual([requests[who].id])
      expect(res.body.stats.pending).toBe(1)
    }
    const all = await call('admin', 'get', '/overtime/get-overtime')
    expect(ids(all)).toEqual([requests.kasir.id, requests.user.id].sort())
  })

  test('a cashier cancels their own request, never a coworker’s', async () => {
    expect((await call('kasir', 'put', `/overtime/cancel/${requests.user.id}`)).status).toBe(403)
    expect((await call('kasir', 'put', `/overtime/cancel/${requests.kasir.id}`)).status).toBe(200)
    await requests.user.reload()
    await requests.kasir.reload()
    expect([requests.user.status, requests.kasir.status]).toEqual(['pending', 'cancelled'])
  })
})
