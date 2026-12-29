'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// V1 F-7: the simple goods sheet for a shop with hundreds of items.
const request = require('supertest')
const ExcelJS = require('exceljs')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { cellNumber } = require('../api/service/simpleProductImport')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = (k) => `smp_${k}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const HEADERS = ['Nama Barang*', 'Kategori*', 'Harga Jual*', 'Harga Modal', 'Stok Awal', 'Stok Minimum', 'Satuan', 'Dijual Timbangan', 'Barcode', 'SKU', 'Merek']

const A = {}
const B = {}
const users = []

const makeUser = async (T, roleType, membership) => {
  const user = await db.user.create({
    userName: uniq('u'), email: `${uniq('u')}@test.com`, roleType, userType: 'admin', status: 'active', store: T.store.id
  })
  users.push(user.id)
  await db.tenantMembership.create({ userId: user.id, tenantId: T.tenant.id, role: membership, status: 'ACTIVE' })
  return signSessionToken({ id: user.id, userName: user.userName, roleType, store: T.store.id }, JWT_SECRET)
}
const seed = async (T, k) => {
  T.tenant = await db.tenant.create({ code: uniq(k).toUpperCase(), name: uniq(k) })
  T.store = await db.location.create({ name: uniq(`${k}1`), status: 'active', tenantId: T.tenant.id })
  T.store2 = await db.location.create({ name: uniq(`${k}2`), status: 'active', tenantId: T.tenant.id })
  T.token = await makeUser(T, 'super_admin', 'tenant_admin')
}
const sheet = async (rows, headers = HEADERS) => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Barang')
  ws.addRow(headers)
  for (const row of rows) ws.addRow(headers.map((h) => row[h.replace('*', '')] ?? null))
  return Buffer.from(await wb.xlsx.writeBuffer())
}
const row = (over = {}) => ({ 'Nama Barang': uniq('b'), Kategori: 'Sembako', 'Harga Jual': 5000, ...over })
const send = async (rows, { T = A, store = T.store.id, dry = false, token = T.token, file } = {}) =>
  request(app)
    .post(`/product/simple-import?store=${store}${dry ? '&dryRun=1' : ''}`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', file ?? (await sheet(rows)), 'barang.xlsx')
const byName = (name) => db.product.findOne({ where: { nameProduct: name } })
const productsOf = (T) => db.product.count({ where: { tenantId: T.tenant.id } })

beforeAll(async () => {
  await seed(A, 'A')
  await seed(B, 'B')
})

afterAll(async () => {
  const tenants = [A.tenant.id, B.tenant.id]
  const stores = [A.store.id, A.store2.id, B.store.id, B.store2.id]
  const pids = (await db.product.findAll({ where: { tenantId: tenants }, attributes: ['id'], paranoid: false })).map((p) => p.id)
  await db.stock_history.destroy({ where: { product: pids }, force: true })
  await db.product_store_stock.destroy({ where: { product: pids }, force: true })
  await db.product_store.destroy({ where: { product: pids }, force: true })
  await db.product.destroy({ where: { id: pids }, force: true })
  await db.category_store.destroy({ where: { store: stores }, force: true })
  await db.category.destroy({ where: { tenantId: tenants }, force: true })
  await db.tenantMembership.destroy({ where: { userId: users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: users } })
  await db.user.destroy({ where: { id: users }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: tenants }, force: true })
})

describe('simple goods import', () => {
  test('the downloaded sheet, filled in, imports as is', async () => {
    const res = await request(app)
      .get(`/product/simple-import/template?store=${A.store.id}`)
      .set('Authorization', `Bearer ${A.token}`)
      .buffer()
      .parse((r, cb) => { const c = []; r.on('data', (x) => c.push(x)); r.on('end', () => cb(null, Buffer.concat(c))) })
    expect(res.status).toBe(200)
    const empty = await send([], { dry: true, file: res.body })
    expect(empty.body).toMatchObject({ code: 'IMPORT_FILE_INVALID', message: expect.stringMatching(/Belum ada barang/) })

    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(res.body)
    const name = uniq('contoh')
    wb.worksheets[0].getRow(2).values = [name, 'Minuman', 4000, 3000, 24, 6, 'botol', 'Tidak', '0089912345', '', 'Aqua']
    const saved = await send([], { file: Buffer.from(await wb.xlsx.writeBuffer()) })
    expect(saved.body.data.counts).toEqual({ total: 1, new: 1, skipped: 0, error: 0 })

    const p = await byName(name)
    expect(p).toMatchObject({
      tenantId: A.tenant.id, price: 4000, costPrice: 3000, minStock: 6, unit: 'botol', baseUnit: 'botol',
      barcode: '0089912345', brand: 'Aqua', status: 'active', isAvailable: true, allowDecimalQty: false,
      sku: `PRD-${String(p.id).padStart(5, '0')}`
    })
    const stock = await db.product_store_stock.findAll({ where: { product: p.id } })
    expect(stock.map((s) => [Number(s.store), Number(s.stock)])).toEqual([[A.store.id, 24]])
    const history = await db.stock_history.findOne({ where: { product: p.id } })
    expect([Number(history.quantityAfter), Number(history.store)]).toEqual([24, A.store.id])
    const category = await db.category.findByPk(p.category)
    expect(category).toMatchObject({ name: 'Minuman', status: 'active', tenantId: A.tenant.id })

    // The cashier list of this outlet has it.
    const list = await request(app)
      .get(`/product/get-product-by-super-admin?store=${A.store.id}&search=${name}`)
      .set('Authorization', `Bearer ${A.token}`)
    expect(list.body.data.map((x) => [x.nameProduct, Number(x.stock)])).toEqual([[name, 24]])
  })

  test('the preview writes nothing', async () => {
    const before = await productsOf(A)
    const name = uniq('kat')
    const res = await send([row({ Kategori: name }), row({ Kategori: name.toUpperCase() })], { dry: true })
    expect(res.body.data).toMatchObject({ saved: false, newCategories: [name], counts: { new: 2, error: 0 } })
    expect(await productsOf(A)).toBe(before)
    expect(await db.category.count({ where: { name } })).toBe(0)
  })

  test('one faulty row refuses the whole file and names the reason', async () => {
    const good = row()
    const twin = row({ SKU: uniq('s') })
    const rows = [
      good,
      row({ 'Nama Barang': null }),
      row({ Kategori: null }),
      row({ 'Harga Jual': 0 }),
      row({ 'Harga Jual': 'lima ribu' }),
      row({ 'Stok Awal': 1.5 }),
      row({ 'Stok Awal': -1 }),
      row({ 'Dijual Timbangan': 'mungkin' }),
      twin,
      row({ SKU: twin.SKU }),
      row({ 'Nama Barang': good['Nama Barang'].toUpperCase() })
    ]
    const res = await send(rows, { dry: true })
    const messages = Object.fromEntries(res.body.data.rows.map((r) => [r.row, r.message]))
    expect(messages).toEqual({
      2: null,
      3: 'Nama Barang wajib diisi',
      4: 'Kategori wajib diisi',
      5: 'Harga Jual wajib diisi',
      6: 'Harga Jual harus angka bulat',
      7: 'Stok Awal pecahan hanya untuk barang timbangan. Isi Dijual Timbangan dengan Ya',
      8: 'Stok Awal harus angka',
      9: 'Dijual Timbangan diisi Ya atau Tidak',
      10: null,
      11: 'SKU sama dengan baris 10',
      12: 'Nama Barang sama dengan baris 2'
    })
    const before = await productsOf(A)
    const save = await send(rows)
    expect(save.status).toBe(400)
    expect(save.body.code).toBe('IMPORT_ROWS_INVALID')
    expect(await productsOf(A)).toBe(before)
  })

  test('sending the same file twice, even at once, adds each item once', async () => {
    const rows = [row({ 'Stok Awal': 5 }), row({ 'Stok Awal': 2.5, 'Dijual Timbangan': 'Ya', Satuan: 'kg' })]
    const results = await Promise.all([send(rows), send(rows)])
    expect(results.map((r) => r.status)).toEqual([200, 200])
    expect(results.map((r) => r.body.data.counts.new).sort()).toEqual([0, 2])
    for (const r of rows) expect(await db.product.count({ where: { nameProduct: r['Nama Barang'] } })).toBe(1)
    const weighed = await byName(rows[1]['Nama Barang'])
    expect(weighed.allowDecimalQty).toBe(true)
    expect(Number(weighed.stock)).toBe(2.5)
    expect(await db.category.count({ where: { tenantId: A.tenant.id, name: 'Sembako' } })).toBe(1)
  })

  test('an existing item keeps its price and stock; a used barcode is named', async () => {
    const first = row({ 'Stok Awal': 7, Barcode: uniq('c').slice(0, 40) })
    await send([first])
    const other = row({ Barcode: first.Barcode })
    const res = await send([{ ...first, 'Harga Jual': 99, 'Stok Awal': 99 }, other])
    // Within one file the second row clashes with the first.
    expect(res.body.code).toBe('IMPORT_ROWS_INVALID')
    const again = await send([{ ...first, 'Harga Jual': 99, 'Stok Awal': 99 }])
    expect(again.body.data.rows[0]).toMatchObject({ status: 'skipped', message: 'Sudah ada' })
    const named = await send([other])
    expect(named.body.data.rows[0]).toMatchObject({ status: 'skipped', message: `Kode sudah dipakai ${first['Nama Barang']}` })
    expect(await byName(first['Nama Barang'])).toMatchObject({ price: 5000 })
  })

  test('another business: same names and SKUs are free, its outlet and categories are not reachable', async () => {
    const mine = row({ SKU: uniq('k'), Kategori: uniq('rahasia') })
    expect((await send([mine])).body.data.counts.new).toBe(1)
    const theirs = await send([mine], { T: B })
    expect(theirs.body.data).toMatchObject({ counts: { new: 1 }, newCategories: [mine.Kategori] })
    const rows = await db.product.findAll({ where: { sku: mine.SKU } })
    expect(new Set(rows.map((p) => p.category)).size).toBe(2)

    const before = await productsOf(B)
    const foreign = await send([row()], { T: A, store: B.store.id })
    expect(foreign.status).toBe(403)
    expect(await productsOf(B)).toBe(before)
  })

  test("a category of the business's other outlet is reused and opened here", async () => {
    const name = uniq('cabang')
    await send([row({ Kategori: name })], { store: A.store2.id })
    const res = await send([row({ Kategori: name })])
    expect(res.body.data.newCategories).toEqual([])
    const category = await db.category.findAll({ where: { name }, include: [{ model: db.category_store, as: 'storeAssignments' }] })
    expect(category).toHaveLength(1)
    expect(category[0].storeAssignments.map((s) => Number(s.store)).sort()).toEqual([A.store.id, A.store2.id].sort())
  })

  test('refuses a cashier, a missing outlet, and files that are not the sheet', async () => {
    const cashier = await makeUser(A, 'kasir', 'cashier')
    expect((await send([row()], { token: cashier })).status).toBe(403)
    expect((await send([row()], { store: '' })).body.code).toBe('STORE_REQUIRED')
    expect((await send([], { file: Buffer.from('bukan excel') })).body.code).toBe('IMPORT_FILE_INVALID')
    const wrong = await send([], { file: await sheet([{ Nama: 'x' }], ['Nama', 'Harga']) })
    expect(wrong.body.message).toMatch(/Nama Barang, Kategori, Harga Jual/)
    const many = await send(Array.from({ length: 1001 }, (_, i) => row({ 'Nama Barang': `n${i} x` })), { dry: true })
    expect(many.body.message).toMatch(/Maksimal 1000/)
  })

  test('a full sheet of 1000 items is saved in one go', async () => {
    const tag = uniq('m')
    const rows = Array.from({ length: 1000 }, (_, i) => row({ 'Nama Barang': `${tag} ${i}`, Kategori: `${tag} ${i % 10}`, 'Stok Awal': i }))
    const file = await sheet(rows)
    const started = Date.now()
    const res = await send([], { file })
    console.log(`1000 items: ${Date.now() - started} ms`)
    expect(res.body.data.counts.new).toBe(1000)
    expect(await db.category.count({ where: { tenantId: A.tenant.id, name: { [db.Sequelize.Op.like]: `${tag}%` } } })).toBe(10)
    const p = await byName(`${tag} 999`)
    expect(Number((await db.product_store_stock.findOne({ where: { product: p.id } })).stock)).toBe(999)
  })

  test.each([[12500, 12500], ['Rp 12.500', 12500], ['1.250.000', 1250000], ['1,5', 1.5], ['2.5', 2.5], ['', null], [{ formula: 'A1', result: 7 }, 7], ['abc', NaN]])(
    'reads %p as %p',
    (value, expected) => expect(cellNumber(value)).toEqual(expected)
  )
})
