'use strict'

// Simple goods import (V1 F-7, 2026-12-29): one short Excel sheet for a shop
// that has hundreds of items to enter. Unlike /product/import (24 columns, all
// outlets) it fills ONE outlet, creates missing categories, and never touches
// an item that already exists — so sending the same file twice adds nothing.
//
// buildPlan() reads only; the caller shows it as a preview and applyPlan()
// writes the same plan inside one transaction.
const ExcelJS = require('exceljs')
const { Op } = require('sequelize')
const db = require('../../db/models')
const { FIELD_MAX } = require('../validation/fieldLimits')
const { generateSku } = require('./productSku')

const MAX_ROWS = 1000
const MAX_MONEY = 2147483647 // product.price is an INTEGER
const MAX_STOCK = 999999
const DEFAULT_UNIT = 'pcs'

const COLUMNS = Object.freeze([
  { key: 'name', header: 'Nama Barang', required: true, width: 32 },
  { key: 'category', header: 'Kategori', required: true, width: 18 },
  { key: 'price', header: 'Harga Jual', required: true, width: 14 },
  { key: 'cost', header: 'Harga Modal', width: 14 },
  { key: 'stock', header: 'Stok Awal', width: 12 },
  { key: 'minStock', header: 'Stok Minimum', width: 14 },
  { key: 'unit', header: 'Satuan', width: 10 },
  { key: 'weighed', header: 'Dijual Timbangan', width: 18 },
  { key: 'barcode', header: 'Barcode', width: 18, text: true },
  { key: 'sku', header: 'SKU', width: 14, text: true },
  { key: 'brand', header: 'Merek', width: 16 }
])

class ImportFileError extends Error {
  constructor(message) {
    super(message)
    this.code = 'IMPORT_FILE_INVALID'
    this.statusCode = 400
  }
}

const headerKey = (value) => cellText(value).replace(/\*/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
const nameKey = (value) => String(value).replace(/\s+/g, ' ').trim().toLowerCase()

/** Text of a cell: formulas give their result, rich text and links their text. */
function cellText(value) {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join('')
    if ('result' in value) return cellText(value.result)
    if ('text' in value) return cellText(value.text)
    return ''
  }
  return String(value)
}

/**
 * Number of a cell, or NaN. Typed text follows Indonesian writing:
 * "Rp 12.500" = 12500, "1,5" = 1.5, "2.5" = 2.5. Empty = null.
 */
const cellNumber = (value) => {
  const raw = value && typeof value === 'object' && 'result' in value ? value.result : value
  if (typeof raw === 'number') return raw
  const text = cellText(raw).replace(/rp\.?/i, '').replace(/\s/g, '')
  if (!text) return null
  if (text.includes(',')) return Number(text.replace(/\./g, '').replace(',', '.'))
  if (/^\d{1,3}(\.\d{3})+$/.test(text)) return Number(text.replace(/\./g, ''))
  return Number(text)
}

const readRows = async (buffer) => {
  const workbook = new ExcelJS.Workbook()
  try {
    await workbook.xlsx.load(buffer)
  } catch {
    throw new ImportFileError('File tidak bisa dibaca. Pakai file Excel .xlsx dari contoh yang diunduh.')
  }
  const sheet = workbook.worksheets[0]
  if (!sheet) throw new ImportFileError('File Excel kosong.')

  const columnOf = {}
  sheet.getRow(1).eachCell((cell, col) => {
    const found = COLUMNS.find((c) => c.header.toLowerCase() === headerKey(cell.value))
    if (found && !columnOf[found.key]) columnOf[found.key] = col
  })
  const missing = COLUMNS.filter((c) => c.required && !columnOf[c.key]).map((c) => c.header)
  if (missing.length) {
    throw new ImportFileError(`Kolom ${missing.join(', ')} tidak ada di baris pertama. Pakai file contoh yang diunduh.`)
  }

  const rows = []
  sheet.eachRow((row, number) => {
    if (number === 1) return
    const cells = {}
    for (const { key } of COLUMNS) cells[key] = columnOf[key] ? row.getCell(columnOf[key]).value : null
    if (Object.values(cells).every((value) => cellText(value).trim() === '')) return
    rows.push({ number, cells })
  })
  if (!rows.length) throw new ImportFileError('Belum ada barang di file ini. Isi mulai dari baris ke-2.')
  if (rows.length > MAX_ROWS) {
    throw new ImportFileError(`Maksimal ${MAX_ROWS} barang per file. File ini berisi ${rows.length}. Bagi jadi beberapa file.`)
  }
  return rows
}

const parseRow = ({ number, cells }) => {
  const errors = []
  const text = (key, label, max) => {
    const value = cellText(cells[key]).replace(/\s+/g, ' ').trim()
    if (value.length > max) errors.push(`${label} maksimal ${max} huruf`)
    return value
  }
  const whole = (key, label) => {
    const value = cellNumber(cells[key]) ?? 0
    if (!Number.isInteger(value) || value < 0) errors.push(`${label} harus angka bulat`)
    else if (value > MAX_MONEY) errors.push(`${label} terlalu besar`)
    return value
  }

  const item = {
    row: number,
    name: text('name', 'Nama Barang', FIELD_MAX.PERSON_NAME),
    category: text('category', 'Kategori', FIELD_MAX.PERSON_NAME),
    unit: text('unit', 'Satuan', FIELD_MAX.UNIT) || DEFAULT_UNIT,
    barcode: text('barcode', 'Barcode', FIELD_MAX.BARCODE) || null,
    sku: text('sku', 'SKU', FIELD_MAX.CODE) || null,
    brand: text('brand', 'Merek', FIELD_MAX.PERSON_NAME) || null,
    price: whole('price', 'Harga Jual'),
    cost: whole('cost', 'Harga Modal'),
    minStock: whole('minStock', 'Stok Minimum')
  }
  if (!item.name) errors.unshift('Nama Barang wajib diisi')
  else if (item.name.length < 2) errors.push('Nama Barang minimal 2 huruf')
  if (!item.category) errors.push('Kategori wajib diisi')
  if (item.price === 0) errors.push('Harga Jual wajib diisi')

  const weighed = cellText(cells.weighed).trim().toLowerCase()
  if (!['', 'ya', 'tidak'].includes(weighed)) errors.push('Dijual Timbangan diisi Ya atau Tidak')
  item.weighed = weighed === 'ya'

  item.stock = cellNumber(cells.stock) ?? 0
  if (!Number.isFinite(item.stock) || item.stock < 0) errors.push('Stok Awal harus angka')
  else if (item.stock > MAX_STOCK) errors.push('Stok Awal terlalu besar')
  else if (!Number.isInteger(item.stock) && !item.weighed) {
    errors.push('Stok Awal pecahan hanya untuk barang timbangan. Isi Dijual Timbangan dengan Ya')
  } else item.stock = Math.round(item.stock * 1000) / 1000

  return { ...item, errors }
}

/** Items of this business (or shared by the platform) that a row may clash with. */
const findExisting = async (items, tenantId, transaction) => {
  const { fn, col, where, literal } = db.Sequelize
  const list = (key) => [...new Set(items.map((i) => i[key]).filter(Boolean))]
  const products = await db.product.findAll({
    where: {
      [Op.and]: [
        {
          [Op.or]: [
            { tenantId },
            literal(
              '("product"."tenantId" IS NULL AND NOT EXISTS (SELECT 1 FROM product_store ps WHERE ps.product = "product".id AND ps."deletedAt" IS NULL))'
            )
          ]
        },
        {
          [Op.or]: [
            where(fn('lower', fn('btrim', col('nameProduct'))), { [Op.in]: [...new Set(items.map((i) => nameKey(i.name)))] }),
            { sku: { [Op.in]: list('sku') } },
            { barcode: { [Op.in]: list('barcode') } }
          ]
        }
      ]
    },
    attributes: ['id', 'nameProduct', 'sku', 'barcode', 'tenantId', 'deletedAt'],
    paranoid: false, // a deleted product still holds its SKU
    transaction
  })
  const live = products.filter((p) => !p.deletedAt)
  return {
    byName: new Map(live.map((p) => [nameKey(p.nameProduct), p])),
    byBarcode: new Map(live.filter((p) => p.barcode).map((p) => [p.barcode, p])),
    bySku: new Map(live.filter((p) => p.sku).map((p) => [p.sku, p])),
    deletedSkus: new Set(products.filter((p) => p.deletedAt && p.sku && p.tenantId === tenantId).map((p) => p.sku))
  }
}

/** Categories by name: usable at this outlet first, then the business's others. */
const findCategories = async (items, storeId, tenantId, transaction) => {
  const { fn, col, where } = db.Sequelize
  const names = [...new Set(items.map((i) => nameKey(i.category)).filter(Boolean))]
  const rows = await db.category.findAll({
    where: where(fn('lower', fn('btrim', col('category.name'))), { [Op.in]: names }),
    attributes: ['id', 'name', 'status', 'tenantId'],
    include: [{ model: db.category_store, as: 'storeAssignments', attributes: ['store'], required: false }],
    order: [['id', 'ASC']],
    transaction
  })
  const found = new Map()
  for (const category of rows) {
    const stores = (category.storeAssignments || []).map((a) => Number(a.store))
    const here = stores.includes(storeId)
    const shared = stores.length === 0 && category.tenantId == null
    if (!here && !shared && category.tenantId !== tenantId) continue
    const rank = (category.status === 'active' ? 0 : 3) + (here ? 0 : shared ? 1 : 2)
    const key = nameKey(category.name)
    if (!found.has(key) || rank < found.get(key).rank) {
      found.set(key, { id: category.id, active: category.status === 'active', needsStore: !here && !shared, rank })
    }
  }
  return found
}

/**
 * What the file would do, row by row: `new`, `skipped` (already there) or
 * `error`. Reads only.
 */
const buildPlan = async (buffer, { storeId, tenantId }, transaction) => {
  const items = (await readRows(buffer)).map(parseRow)
  const [existing, categories] = await Promise.all([
    findExisting(items, tenantId, transaction),
    findCategories(items, storeId, tenantId, transaction)
  ])

  const seen = { name: new Map(), sku: new Map(), barcode: new Map() }
  const newCategories = new Map()
  const rows = items.map(({ errors, ...item }) => {
    for (const [key, label] of [['name', 'Nama Barang'], ['sku', 'SKU'], ['barcode', 'Barcode']]) {
      const value = key === 'name' ? nameKey(item.name) : item[key]
      if (!value) continue
      if (seen[key].has(value)) errors.push(`${label} sama dengan baris ${seen[key].get(value)}`)
      else seen[key].set(value, item.row)
    }
    if (errors.length) return { ...item, status: 'error', message: errors.join('. ') }

    const twin =
      existing.byName.get(nameKey(item.name)) ||
      (item.sku && existing.bySku.get(item.sku)) ||
      (item.barcode && existing.byBarcode.get(item.barcode))
    if (twin) {
      const same = nameKey(twin.nameProduct) === nameKey(item.name)
      return {
        ...item,
        status: 'skipped',
        message: same ? 'Sudah ada' : `Kode sudah dipakai ${twin.nameProduct}`
      }
    }
    if (item.sku && existing.deletedSkus.has(item.sku)) {
      return { ...item, status: 'error', message: 'SKU masih dipakai barang yang sudah dihapus' }
    }
    const category = categories.get(nameKey(item.category))
    if (category && !category.active) {
      return { ...item, status: 'error', message: `Kategori ${item.category} sedang nonaktif` }
    }
    if (!category && !newCategories.has(nameKey(item.category))) {
      newCategories.set(nameKey(item.category), item.category)
    }
    return { ...item, status: 'new', message: null }
  })
  const count = (status) => rows.filter((r) => r.status === status).length
  return {
    rows,
    categories,
    newCategories: [...newCategories.values()],
    counts: { total: rows.length, new: count('new'), skipped: count('skipped'), error: count('error') }
  }
}

/** Two uploads for one business run one after the other, so the second sees the first. */
const lockTenant = (tenantId, transaction) =>
  db.sequelize.query("SELECT pg_advisory_xact_lock(hashtext('simple-product-import'), :tenantId)", {
    replacements: { tenantId },
    transaction
  })

const ensureCategories = async (plan, { storeId, userId }, transaction) => {
  const idOf = new Map([...plan.categories].map(([key, c]) => [key, c.id]))
  const used = new Set(plan.rows.filter((r) => r.status === 'new').map((r) => nameKey(r.category)))
  const assign = [...plan.categories].filter(([key, c]) => used.has(key) && c.needsStore).map(([, c]) => c.id)
  for (const name of plan.newCategories) {
    const category = await db.category.create(
      { name, value: name.toLowerCase(), color: '#0f172a', sortOrder: 0, status: 'active', createdBy: userId ?? null },
      { transaction }
    )
    idOf.set(nameKey(name), category.id)
    assign.push(category.id)
  }
  if (assign.length) {
    await db.category_store.bulkCreate(assign.map((category) => ({ category, store: storeId })), { transaction })
  }
  return idOf
}

const assignSkus = async (products, tenantId, transaction) => {
  const auto = products.filter((p) => !p.sku)
  if (!auto.length) return
  const base = new Map(auto.map((p) => [p.id, `PRD-${String(p.id).padStart(5, '0')}`]))
  const taken = new Set(
    (
      await db.product.findAll({
        where: { tenantId, sku: { [Op.in]: [...base.values()] } },
        attributes: ['sku'],
        paranoid: false,
        transaction
      })
    ).map((p) => p.sku)
  )
  const pairs = []
  for (const [id, sku] of base) pairs.push([id, taken.has(sku) ? await generateSku(id, tenantId, transaction) : sku])
  await db.sequelize.query(
    `UPDATE product p SET sku = v.sku
       FROM unnest(ARRAY[:ids]::int[], ARRAY[:skus]::text[]) AS v(id, sku)
      WHERE p.id = v.id`,
    { replacements: { ids: pairs.map((x) => x[0]), skus: pairs.map((x) => x[1]) }, transaction }
  )
}

const applyPlan = async (plan, { storeId, tenantId, userId }, transaction) => {
  const fresh = plan.rows.filter((r) => r.status === 'new')
  if (!fresh.length) return []
  const categoryId = await ensureCategories(plan, { storeId, userId }, transaction)
  const products = await db.product.bulkCreate(
    fresh.map((r) => ({
      tenantId,
      nameProduct: r.name,
      sku: r.sku,
      barcode: r.barcode,
      brand: r.brand,
      category: categoryId.get(nameKey(r.category)),
      price: r.price,
      costPrice: r.cost,
      stock: r.stock,
      minStock: r.minStock,
      unit: r.unit,
      baseUnit: r.unit,
      allowDecimalQty: r.weighed,
      status: 'active',
      isAvailable: true,
      createdBy: userId ?? null
    })),
    { transaction, returning: true }
  )
  await assignSkus(products, tenantId, transaction)
  await db.product_store.bulkCreate(products.map((p) => ({ product: p.id, store: storeId })), { transaction })
  const now = new Date()
  // DR-14: the outlet row is the stock the cashier sees, also when it is 0.
  await db.product_store_stock.bulkCreate(
    products.map((p, i) => ({ product: p.id, store: storeId, stock: fresh[i].stock, updatedAt: now })),
    { transaction }
  )
  const stocked = products.map((p, i) => ({ id: p.id, ...fresh[i] })).filter((r) => r.stock > 0)
  if (stocked.length) {
    await db.stock_history.bulkCreate(
      stocked.map((r) => ({
        product: r.id,
        store: storeId,
        referenceType: 'adjustment',
        quantityBefore: 0,
        quantityChange: r.stock,
        quantityAfter: r.stock,
        unit: r.unit,
        notes: 'Stok awal dari impor Excel',
        createdBy: userId ?? null
      })),
      { transaction }
    )
  }
  return products.map((p) => p.id)
}

/** The empty sheet to fill in, plus a sheet explaining each column. */
const buildTemplate = async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Barang', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = COLUMNS.map((c) => ({
    key: c.key,
    header: c.required ? `${c.header}*` : c.header,
    width: c.width,
    // Text cells keep a barcode's leading zeros and all its digits.
    style: c.text ? { numFmt: '@' } : {}
  }))
  const header = sheet.getRow(1)
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } }
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF047857' } }
  header.height = 22
  const weighedColumn = sheet.getColumn('weighed').letter
  for (let row = 2; row <= MAX_ROWS + 1; row += 1) {
    sheet.getCell(`${weighedColumn}${row}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"Ya,Tidak"']
    }
  }

  const help = workbook.addWorksheet('Petunjuk')
  help.columns = [{ width: 20 }, { width: 70 }, { width: 24 }]
  help.addRow(['Kolom', 'Cara mengisi', 'Contoh']).font = { bold: true }
  help.addRows([
    ['Nama Barang*', 'Wajib. Tidak boleh sama dengan barang lain.', 'Gula Pasir 1 kg'],
    ['Kategori*', 'Wajib. Kategori yang belum ada dibuat otomatis.', 'Sembako'],
    ['Harga Jual*', 'Wajib. Angka saja, tanpa koma.', '17500'],
    ['Harga Modal', 'Harga beli per satuan, untuk menghitung laba.', '15500'],
    ['Stok Awal', 'Jumlah barang sekarang. Kosong berarti 0.', '24'],
    ['Stok Minimum', 'Muncul peringatan kalau stok sampai angka ini.', '6'],
    ['Satuan', 'Kosong berarti pcs.', 'pcs'],
    ['Dijual Timbangan', 'Ya kalau bisa dibeli pecahan, misalnya 1,5 kg.', 'Tidak'],
    ['Barcode', 'Angka di bawah garis barcode, untuk dipindai di kasir.', '8991234567890'],
    ['SKU', 'Kode sendiri. Kosong berarti dibuat otomatis.', 'GULA-1KG'],
    ['Merek', 'Boleh kosong.', 'Gulaku']
  ])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

module.exports = {
  COLUMNS,
  MAX_ROWS,
  ImportFileError,
  cellNumber,
  buildPlan,
  applyPlan,
  lockTenant,
  buildTemplate
}
