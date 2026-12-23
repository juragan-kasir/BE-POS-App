process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const excelJS = require('exceljs')
const app = require('../api/index')
const db = require('../db/models')
const { signSessionToken } = require('../test-helpers/authSession')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const NAME = 'OPNAME_SCOPE Nasi Goreng'
const HEADERS = ['No.', 'Kode Barang', 'Nama Barang', 'Satuan', 'Lokasi', 'Stok Awal', 'Barang Masuk', 'Barang Keluar', 'Stok Akhir', 'Stok Fisik', 'Selisih', 'Keterangan']

// Two businesses that sell a product with the same name. B's row is created
// first, so an unscoped lookup by name finds B's.
const biz = {}
let category

const makeBusiness = async (key, userId) => {
  const tenant = await db.tenant.create({ code: `opn-${key}-${process.pid}-${Date.now().toString(36)}`, name: `Opname ${key}`, status: 'active' })
  const store = await db.location.create({ name: `OPNAME_SCOPE_${key}`, status: 'active', tenantId: tenant.id })
  const product = await db.product.create({ nameProduct: NAME, category: category.id, price: 1000, stock: 99, tenantId: tenant.id })
  await db.product_store.create({ product: product.id, store: store.id })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 99 })
  await db.user.create({ id: userId, userName: `opn_scope_${key}`, email: `opn-scope-${key}@test.com`, roleType: 'super_admin', userType: 'super_admin', store: store.id, status: 'active', fullName: key })
  const token = await signSessionToken({ id: userId, userName: `opn_scope_${key}`, roleType: 'super_admin', store: store.id }, JWT_SECRET)
  biz[key] = { tenant, store, product, userId, token }
}

beforeAll(async () => {
  category = await db.category.create({ name: 'OPNAME_SCOPE_CATEGORY' })
  await makeBusiness('B', 7492)
  await makeBusiness('A', 7491)
})

afterAll(async () => {
  const stores = Object.values(biz).map((b) => b.store.id)
  const products = Object.values(biz).map((b) => b.product.id)
  const opnames = await db.stockOpname.findAll({ where: { store: stores }, attributes: ['id'], paranoid: false })
  await db.stockOpnameItem.destroy({ where: { stockOpname: opnames.map((o) => o.id) }, force: true })
  await db.stockOpname.destroy({ where: { store: stores }, force: true })
  await db.stock_history.destroy({ where: { product: products }, force: true })
  await db.product_store_stock.destroy({ where: { product: products }, force: true })
  await db.product_store.destroy({ where: { product: products }, force: true })
  await db.user.destroy({ where: { id: Object.values(biz).map((b) => b.userId) }, force: true })
  await db.product.destroy({ where: { id: products }, force: true })
  await db.category.destroy({ where: { id: category.id }, force: true })
})

beforeEach(async () => {
  for (const b of Object.values(biz)) {
    await db.product.update({ stock: 99 }, { where: { id: b.product.id } })
    await db.product_store_stock.destroy({ where: { product: b.product.id }, force: true })
    await db.product_store_stock.create({ product: b.product.id, store: b.store.id, stock: 99 })
  }
})

const stockOf = async (key) => ({
  total: Number((await db.product.findByPk(biz[key].product.id)).stock),
  rows: (await db.product_store_stock.findAll({ where: { product: biz[key].product.id } })).map((r) => [r.store, Number(r.stock)])
})
const untouched = (key) => ({ total: 99, rows: [[biz[key].store.id, 99]] })
const counted = (key, n) => ({ total: n, rows: [[biz[key].store.id, n]] })
const auth = (r) => r.set('Authorization', `Bearer ${biz.A.token}`)
const create = (items, status = 'draft') => auth(request(app).post('/stock-opname/create')).send({ store: biz.A.store.id, status, items })
const complete = (id) => auth(request(app).patch(`/stock-opname/status/${id}`)).send({ status: 'completed' })
const upload = async (...counts) => {
  const wb = new excelJS.Workbook()
  const ws = wb.addWorksheet('Stock Opname')
  ws.addRow(HEADERS)
  counts.forEach((c, i) => ws.addRow([i + 1, 'X', NAME, 'pcs', biz.A.store.name, 99, 0, 0, 99, c, null, '']))
  return auth(request(app).post('/stock-opname/upload-excel'))
    .field('store', String(biz.A.store.id))
    .attach('file', Buffer.from(await wb.xlsx.writeBuffer()), 'opname.xlsx')
}

describe('a count only reaches products of the business that owns the outlet', () => {
  test('Excel upload, matched by name', async () => {
    const up = await upload(7)
    expect(up.status).toBe(201)
    expect((await complete(up.body.data.id)).status).toBe(200)
    expect(await stockOf('B')).toEqual(untouched('B'))
    expect(await stockOf('A')).toEqual(counted('A', 7))
  })

  test('created as completed, matched by name', async () => {
    expect((await create([{ namaBarang: NAME, stokFisikJumlah: 5 }], 'completed')).status).toBe(201)
    expect(await stockOf('B')).toEqual(untouched('B'))
    expect(await stockOf('A')).toEqual(counted('A', 5))
  })

  test.each(['draft', 'completed'])('the id of another business\'s product is refused (%s)', async (status) => {
    const r = await create([{ product: biz.B.product.id, namaBarang: NAME, stokFisikJumlah: 5 }], status)
    expect(r.status).toBe(404)
    expect(await stockOf('B')).toEqual(untouched('B'))
    expect(await stockOf('A')).toEqual(untouched('A'))
  })

  test('update refuses it too and keeps the draft lines', async () => {
    const id = (await create([{ product: biz.A.product.id, stokFisikJumlah: 5 }])).body.data.id
    const r = await auth(request(app).put(`/stock-opname/update/${id}`)).send({ items: [{ productId: biz.B.product.id, stokFisikJumlah: 1 }] })
    expect(r.status).toBe(404)
    const lines = await db.stockOpnameItem.findAll({ where: { stockOpname: id } })
    expect(lines.map((l) => l.product)).toEqual([biz.A.product.id])
  })

  test('an old draft that already names a foreign product does not change it', async () => {
    const id = (await create([{ namaBarang: NAME, stokFisikJumlah: 4 }])).body.data.id
    await db.stockOpnameItem.update({ product: biz.B.product.id }, { where: { stockOpname: id } })
    expect((await complete(id)).status).toBe(200)
    expect(await stockOf('B')).toEqual(untouched('B'))
    expect(await stockOf('A')).toEqual(counted('A', 4))
  })
})

describe('a missing physical count is never read as 0', () => {
  test.each([[null], [''], ['abc']])('Excel: %p is refused with its row number', async (blank) => {
    const r = await upload(5, blank)
    expect(r.status).toBe(400)
    expect(r.body.errors).toEqual([expect.stringMatching(/Baris 3.*Stok Fisik/)])
  })

  test('Excel: a typed 0 and a formula result are counts', async () => {
    const r = await upload(0, { formula: '4+4', result: 8 })
    expect(r.status).toBe(201)
    const lines = await db.stockOpnameItem.findAll({ where: { stockOpname: r.body.data.id }, order: [['id', 'ASC']] })
    expect(lines.map((l) => Number(l.stokFisikJumlah))).toEqual([0, 8])
  })

  test('a draft keeps the blank; completing it is refused until counted', async () => {
    const made = await create([{ product: biz.A.product.id, namaBarang: NAME, stokFisikJumlah: null }])
    expect(made.status).toBe(201)
    const id = made.body.data.id
    expect((await db.stockOpnameItem.findOne({ where: { stockOpname: id } })).stokFisikJumlah).toBeNull()
    const r = await complete(id)
    expect(r.status).toBe(422)
    expect(r.body.message).toContain(NAME)
    expect(await stockOf('A')).toEqual(untouched('A'))
    expect((await db.stockOpname.findByPk(id)).status).toBe('draft')

    expect((await auth(request(app).put(`/stock-opname/update/${id}`)).send({ items: [{ product: biz.A.product.id, stokFisikJumlah: 0 }] })).status).toBe(200)
    expect((await complete(id)).status).toBe(200)
    expect(await stockOf('A')).toEqual(counted('A', 0))
  })

  test('created as completed without a count is refused', async () => {
    const r = await create([{ product: biz.A.product.id, namaBarang: NAME }], 'completed')
    expect(r.status).toBe(422)
    expect(await stockOf('A')).toEqual(untouched('A'))
  })

  test('actualStock alone is the count', async () => {
    expect((await create([{ product: biz.A.product.id, actualStock: 6 }], 'completed')).status).toBe(201)
    expect(await stockOf('A')).toEqual(counted('A', 6))
  })
})

test('the list says who made and who last changed a count', async () => {
  const id = (await create([{ productId: String(biz.A.product.id), stokFisikJumlah: 5 }])).body.data.id
  expect((await complete(id)).status).toBe(200)
  expect(await stockOf('A')).toEqual(counted('A', 5))
  const r = await auth(request(app).get('/stock-opname/get-all')).query({ location: biz.A.store.id, limit: 100 })
  expect(r.status).toBe(200)
  const row = r.body.data.find((o) => o.id === id)
  expect(row.createdByUser).toMatchObject({ id: biz.A.userId, fullName: 'A' })
  expect(row.modifiedByUser).toMatchObject({ id: biz.A.userId, fullName: 'A' })
})
