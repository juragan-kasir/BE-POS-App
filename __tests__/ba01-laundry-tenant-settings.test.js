'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BA-01 (audit 2026-12-15): FE-LAUNDRY "Pengaturan Tenant" showed "disimpan"
// but kept profile, approval threshold and invoice footer in the browser only.
// They now live in the outlet's laundrySettings and must survive a later
// outlet save, which only sends the outlet's own keys.
const request = require('supertest')
const bcrypt = require('bcrypt')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`
const created = { users: [], stores: [], tenants: [] }
let tenant
let store
let saAuth
let hash

beforeAll(async () => {
  tenant = await db.tenant.create({ code: `ba01-${RUN}`, name: `BA01 ${RUN}`, status: 'active' })
  created.tenants.push(tenant.id)
  hash = await bcrypt.hash('123456', 4)
  store = await db.location.create({
    name: `BA01_STORE_${RUN}`,
    status: 'active',
    businessType: 'laundry',
    tenantId: tenant.id,
    laundrySettings: { serviceModel: 'hybrid', minDpPercent: 20, storageDays: 30, ownerPinHash: hash }
  })
  created.stores.push(store.id)
  const sa = await db.user.create({
    userName: `ba01_sa_${RUN}`,
    email: `ba01_sa_${RUN}@t.test`,
    roleType: 'super_admin',
    userType: 'super_admin',
    status: 'active'
  })
  created.users.push(sa.id)
  saAuth = {
    Authorization: `Bearer ${await signSessionToken({ id: sa.id, userName: sa.userName, roleType: 'super_admin' }, JWT_SECRET)}`
  }
})

afterAll(async () => {
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where: { id: created.stores }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

const edit = (laundrySettings) =>
  request(app)
    .put('/location/edit-location')
    .set(saAuth)
    .send({ data: { id: store.id, name: `BA01_STORE_${RUN}`, laundrySettings } })

test('tenant settings are stored and returned', async () => {
  const res = await edit({ serviceModel: 'hybrid', minDpPercent: 20, storageDays: 30, profile: 'small', approvalThreshold: 250000, invoiceFooter: 'Terima kasih, cucian aman di kami' })
  expect(res.status).toBe(200)
  expect(res.body.data.laundrySettings).toMatchObject({ profile: 'small', approvalThreshold: 250000, invoiceFooter: 'Terima kasih, cucian aman di kami' })
  const fresh = await db.location.findByPk(store.id)
  expect(fresh.laundrySettings).toMatchObject({ profile: 'small', approvalThreshold: 250000 })
})

test('an outlet save without those keys keeps them (and the owner PIN)', async () => {
  const res = await edit({ serviceModel: 'hybrid', minDpPercent: 40, storageDays: 14 })
  expect(res.status).toBe(200)
  const fresh = await db.location.findByPk(store.id)
  expect(fresh.laundrySettings).toMatchObject({ minDpPercent: 40, storageDays: 14, profile: 'small', approvalThreshold: 250000, invoiceFooter: 'Terima kasih, cucian aman di kami' })
  expect(fresh.getDataValue('laundrySettings').ownerPinHash).toBe(hash)
})

test('invalid values fall back to safe defaults', async () => {
  await edit({ serviceModel: 'hybrid', profile: 'mega', approvalThreshold: -5, invoiceFooter: 'x'.repeat(400) })
  const fresh = await db.location.findByPk(store.id)
  expect(fresh.laundrySettings.profile).toBe('medium')
  expect(fresh.laundrySettings.approvalThreshold).toBe(0)
  expect(fresh.laundrySettings.invoiceFooter).toHaveLength(300)
})
