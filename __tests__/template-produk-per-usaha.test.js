'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// 2026-12-29: GET /product/template filled the sheet with the products,
// categories, suppliers, taxes and outlets of EVERY tenant, and GET
// /product/download did the same for products when no single outlet was
// picked. The empty rows also carried a running "No.", which the importer
// reads as a product id.
const request = require('supertest')
const ExcelJS = require('exceljs')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = (k) =>
  `tpl_${k}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const A = {}
const B = {}
const users = []

const seedTenant = async (T, k) => {
  T.tenant = await db.tenant.create({ code: uniq(k).toUpperCase(), name: uniq(`T${k}`) })
  T.store = await db.location.create({ name: uniq(`S${k}`), status: 'active', tenantId: T.tenant.id })
  T.store2 = await db.location.create({ name: uniq(`S2${k}`), status: 'active', tenantId: T.tenant.id })
  T.category = await db.category.create({ name: uniq(`C${k}`), status: 'active' })
  await db.category_store.create({ category: T.category.id, store: T.store.id })
  T.supplier = await db.supplier.create({ name: uniq(`P${k}`), status: 'active', store: [T.store.id] })
  T.tax = await db.taxConfig.create({ name: uniq(`X${k}`), rate: 11, status: 'active', store: T.store.id })
  T.product = await db.product.create({
    nameProduct: uniq(`B${k}`),
    sku: uniq(`K${k}`),
    category: T.category.id,
    price: 1000,
    status: 'active',
    unit: 'pcs',
    baseUnit: 'pcs',
    tenantId: T.tenant.id
  })
  await db.product_store.create({ product: T.product.id, store: T.store.id })
  const owner = await db.user.create({
    userName: uniq(`owner${k}`),
    email: `${uniq(`owner${k}`)}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    status: 'active',
    store: T.store.id
  })
  users.push(owner.id)
  await db.tenantMembership.create({
    userId: owner.id,
    tenantId: T.tenant.id,
    role: 'tenant_admin',
    status: 'ACTIVE'
  })
  T.token = await signSessionToken(
    { id: owner.id, userName: owner.userName, roleType: 'super_admin', store: T.store.id },
    JWT_SECRET
  )
}

const binary = (res, cb) => {
  const chunks = []
  res.on('data', (c) => chunks.push(c))
  res.on('end', () => cb(null, Buffer.concat(chunks)))
}
const sheetOf = async (path) => {
  const res = await request(app)
    .get(path)
    .set('Authorization', `Bearer ${A.token}`)
    .buffer()
    .parse(binary)
  expect(res.status).toBe(200)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(res.body)
  return { buffer: res.body, ws: wb.worksheets[0], wb }
}
const everything = (ws) => JSON.stringify(ws.model)
// First row below the products already listed.
const emptyRow = (ws) => {
  let n = 2
  while (ws.getRow(n).getCell(2).value) n += 1
  return ws.getRow(n)
}
const importBuffer = (buffer) =>
  request(app)
    .post(`/product/import?store=${A.store.id}`)
    .set('Authorization', `Bearer ${A.token}`)
    .attach('file', Buffer.from(buffer), 'produk.xlsx')

beforeAll(async () => {
  // B first: its product ids are lower, like a real neighbour's.
  await seedTenant(B, 'B')
  await seedTenant(A, 'A')
})

afterAll(async () => {
  const tenants = [A.tenant.id, B.tenant.id]
  const stores = [A.store.id, A.store2.id, B.store.id, B.store2.id]
  const pids = (await db.product.findAll({ where: { tenantId: tenants }, paranoid: false })).map((p) => p.id)
  await db.stock_history.destroy({ where: { product: pids }, force: true })
  await db.product_store_stock.destroy({ where: { product: pids }, force: true })
  await db.product_store.destroy({ where: { product: pids }, force: true })
  await db.product.destroy({ where: { id: pids }, force: true })
  await db.taxConfig.destroy({ where: { id: [A.tax.id, B.tax.id] }, force: true })
  await db.supplier.destroy({ where: { id: [A.supplier.id, B.supplier.id] }, force: true })
  await db.category_store.destroy({ where: { store: stores }, force: true })
  await db.category.destroy({ where: { id: [A.category.id, B.category.id] }, force: true })
  await db.tenantMembership.destroy({ where: { userId: users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: users } })
  await db.user.destroy({ where: { id: users }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: tenants }, force: true })
})

describe('product Excel template and download stay inside the business', () => {
  test('the template lists only the own products, categories, suppliers, taxes and outlets', async () => {
    const { ws } = await sheetOf(`/product/template?store=${A.store.id}`)
    const text = everything(ws)
    for (const own of [A.product.nameProduct, A.category.name, A.supplier.name, A.tax.name, A.store.name])
      expect(text).toContain(own)
    for (const other of [B.product.nameProduct, B.category.name, B.supplier.name, B.tax.name, B.store.name])
      expect(text).not.toContain(other)
  })

  test.each([['one outlet', () => `?store=${A.store.id}`], ['all outlets', () => '?store=all'], ['no store', () => '']])(
    'the download holds only own products (%s)',
    async (_label, query) => {
      const text = everything((await sheetOf(`/product/download${query()}`)).ws)
      expect(text).toContain(A.product.nameProduct)
      expect(text).not.toContain(B.product.nameProduct)
    }
  )

  test('a product typed into an empty template row is added as a new product', async () => {
    const { ws, wb } = await sheetOf(`/product/template?store=${A.store.id}`)
    const name = uniq('baru')
    const row = emptyRow(ws)
    expect(row.getCell(1).value).toBeNull()
    row.getCell(2).value = name
    row.getCell(6).value = A.category.name
    row.getCell(9).value = A.store.name
    row.getCell(15).value = 5000
    row.getCell(17).value = 4
    const res = await importBuffer(await wb.xlsx.writeBuffer())
    expect(res.body.message).toMatch(/Berhasil/)
    expect(res.body.data.created).toHaveLength(1)
    expect(res.body.data.updated.map((p) => p.id)).toEqual([A.product.id])
    const created = await db.product.findOne({ where: { nameProduct: name } })
    expect(created.tenantId).toBe(A.tenant.id)
    expect(Number(created.price)).toBe(5000)
  })

  test('products are listed in a fixed order, also after one was edited', async () => {
    await db.product.update({ price: 1500 }, { where: { id: A.product.id } }) // moves the row on disk
    const { ws } = await sheetOf(`/product/template?store=${A.store.id}`)
    const listed = [2, 3].map((n) => Number(ws.getRow(n).getCell(1).value))
    expect(listed[0]).toBe(A.product.id)
    expect(listed[1]).toBeGreaterThan(listed[0])
  })

  test("an old sheet whose running number is a neighbour's product id adds a new product", async () => {
    const { ws, wb } = await sheetOf(`/product/template?store=${A.store.id}`)
    const name = uniq('nomorlama')
    const row = emptyRow(ws)
    row.getCell(1).value = B.product.id
    row.getCell(2).value = name
    row.getCell(6).value = A.category.name
    row.getCell(9).value = A.store.name
    ws.getRow(row.number + 1).getCell(1).value = 3 // numbered but otherwise empty: skipped
    const res = await importBuffer(await wb.xlsx.writeBuffer())
    expect(res.body.message).toMatch(/Berhasil/)
    expect(res.body.data.created.map((p) => p.nameProduct)).toEqual([name])
    expect((await db.product.findByPk(B.product.id)).nameProduct).toBe(B.product.nameProduct)
  })
})
