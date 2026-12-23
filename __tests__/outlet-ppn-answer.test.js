'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// FL-04: the outlet form asks whether the business is PKP. "No" must make the
// new outlet charge 0% even when a global PPN row exists.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { pickAppliedPpn } = require('../utils/taxResolution')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'pkp'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], stores: [] }

const mkUser = async (attrs) => {
  const user = await db.user.create({
    userName: `${P}_${uniq()}`,
    email: `${P}_${uniq()}@test.com`,
    status: 'active',
    ...attrs
  })
  created.users.push(user.id)
  return user
}
const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store ?? undefined }, JWT_SECRET)
const outletBody = (name, extra = {}) => ({ name, status: 'active', timezone: 'Asia/Jakarta', businessType: 'laundry', ...extra })

let home

beforeAll(async () => {
  home = await db.tenant.create({ code: `${P}-home-${uniq()}`, name: 'PKP Home', status: 'active' })
  created.tenants.push(home.id)
})

afterAll(async () => {
  const ids = created.stores
  const own = await db.location.findAll({ where: { tenantId: created.tenants }, attributes: ['id'], paranoid: false })
  const storeIds = [...new Set([...ids, ...own.map((l) => l.id)])]
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.taxConfig.destroy({ where: { store: storeIds }, force: true })
  await db.location.destroy({ where: { id: storeIds }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

const createOutlet = async (extra) => {
  const owner = await mkUser({ roleType: 'admin', userType: 'admin', store: null })
  await db.tenantMembership.create({ userId: owner.id, tenantId: home.id, role: 'tenant_admin', status: 'ACTIVE' })
  const res = await request(app)
    .post('/location/add-new-location')
    .set('Authorization', `Bearer ${await tokenFor(owner)}`)
    .send(outletBody(`PKP_${uniq()}`, extra))
  return res
}
const ownTax = (store) => db.taxConfig.findAll({ where: { store }, raw: true })
// A global 11% row as seeded on UAT/production, without touching shared rows.
const globalPpn = { id: 0, store: null, rate: 11, updatedAt: new Date() }

describe('PPN answer on the outlet form', () => {
  it('not PKP: the outlet gets its own 0% row, which beats the global PPN', async () => {
    const res = await createOutlet({ isPkp: false })
    expect(res.status).toBe(201)
    const rows = await ownTax(res.body.data.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'ppn', status: 'active', rate: 0, tenantId: home.id })
    expect(pickAppliedPpn([globalPpn, ...rows]).rate).toBe(0)
  })

  it('PKP: the outlet gets its own 11% row', async () => {
    const res = await createOutlet({ isPkp: true })
    expect(res.status).toBe(201)
    const rows = await ownTax(res.body.data.id)
    expect(rows.map((r) => r.rate)).toEqual([11])
  })

  it('no answer: nothing is stored, the outlet keeps following the global PPN', async () => {
    const res = await createOutlet({})
    expect(res.status).toBe(201)
    expect(await ownTax(res.body.data.id)).toEqual([])
  })

  it('the outlet is not created when its PPN row cannot be stored', async () => {
    const name = `PKP_FAIL_${uniq()}`
    const spy = jest.spyOn(db.taxConfig, 'create').mockRejectedValueOnce(new Error('tax write failed'))
    const res = await createOutlet({ name, isPkp: false })
    spy.mockRestore()
    expect(res.status).toBe(500)
    expect(await db.location.count({ where: { name } })).toBe(0)
  })
})
