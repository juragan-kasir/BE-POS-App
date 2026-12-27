'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

jest.mock('../utils/cloudinaryStorage', () => ({
  ...jest.requireActual('../utils/cloudinaryStorage'),
  uploadToCloudinaryWithDedup: jest.fn(async () => ({ url: 'https://img.test/same-logo.png' }))
}))

const request = require('supertest')
const ExcelJS = require('exceljs')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

// Names and pictures are unique inside one business, not across all of them:
// "Cabang Utara", "QRIS" or a picture of business A must not stop business B.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const S = Date.now()
const business = {}

const mk = async (key) => {
  const tenant = await db.tenant.create({ code: `npb-${key}-${S}`, name: `NPB ${key} ${S}` })
  const home = await db.location.create({ name: `NPB_HOME_${key}_${S}`, status: 'active', tenantId: tenant.id })
  const user = await db.user.create({
    userName: `npb_${key}_${S}`, email: `npb_${key}_${S}@test.com`, roleType: 'super_admin', userType: 'admin', store: home.id, status: 'active'
  })
  await db.tenantMembership.create({ userId: user.id, tenantId: tenant.id, role: 'tenant_admin', status: 'ACTIVE' })
  const token = await signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)
  business[key] = { tenant, home, token }
}
const post = (key, url) => request(app).post(url).set('Authorization', `Bearer ${business[key].token}`)
const addOutlet = (key, name, photo) => {
  const data = { name, category: 'Branch', status: 'active', address: 'Jl. 1', phoneNumber: '081200000000' }
  if (!photo) return post(key, '/location/add-new-location').send(data)
  return post(key, '/location/add-new-location')
    .field('data', JSON.stringify(data))
    .attach('image', Buffer.from('x'), { filename: 'logo.png', contentType: 'image/png' })
}
const sheet = async (rows) => {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Data')
  rows.forEach((row) => worksheet.addRow(row))
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
const importRows = async (key, url, rows) =>
  post(key, url).attach('file', await sheet(rows), {
    filename: 'data.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  })

beforeAll(async () => {
  await mk('a')
  await mk('b')
})
afterAll(() => db.sequelize.close())

test('two businesses may use the same outlet name; one business may not repeat it', async () => {
  const name = `Cabang Utara ${S}`
  expect((await addOutlet('a', name)).status).toBe(201)
  const other = await addOutlet('b', name)
  expect(other.status).toBe(201)
  expect((await db.location.findByPk(other.body.data.id)).tenantId).toBe(business.b.tenant.id)
  expect((await addOutlet('b', name)).status).toBe(403)
})

test('two businesses may use the same picture; one business may not repeat it', async () => {
  expect((await addOutlet('a', `Foto A ${S}`, true)).status).toBe(201)
  expect((await addOutlet('b', `Foto B ${S}`, true)).status).toBe(201)
  expect((await addOutlet('b', `Foto B2 ${S}`, true)).status).toBe(409)
})

test.each([
  ['/type-payment/import', 'type_payment', ['Nama', 'Tipe', 'Deskripsi', 'Status'], (name) => [name, 'e-wallet', '', 'active']],
  ['/tax-config/import', 'taxConfig', ['Nama', 'Tipe', 'Tarif', 'Deskripsi', 'Status'], (name) => [name, 'ppn', 11, '', 'active']]
])('%s skips a name of the same outlet only', async (url, model, header, row) => {
  const name = `NPB ${model} ${S}`
  for (const key of ['a', 'b']) {
    const res = await importRows(key, url, [header, row(name)])
    expect([key, res.status, res.body.data?.created]).toEqual([key, 201, 1])
  }
  const again = await importRows('b', url, [header, row(name)])
  expect(again.body.data).toMatchObject({ created: 0, skipped: 1 })
  const rows = await db[model].findAll({ where: { name } })
  expect(rows.map((r) => Number(r.store)).sort()).toEqual([business.a.home.id, business.b.home.id].sort())
})
