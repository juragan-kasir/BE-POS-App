'use strict'

const db = require('../../db/models')
const { MAX_MAGNITUDE } = require('../../utils/decimalQuantityGuard')
const { adjustIngredientStockBatch } = require('./stockMutationService')
const { ingredientBaseUnitCost, ingredientCostColumns } = require('./itemCostService')
const { averageCost, checkQuantity } = require('./ingredientProcessingService')

// Ingredient lines of a stock transfer. Every outlet has its own ingredient
// rows, so what leaves "Wedang Jahe" of the kitchen arrives in "Wedang Jahe"
// of the branch — matched by name, created there the first time — together
// with its cost, averaged into what the branch already had.

const fail = (statusCode, message, code) => {
  const e = new Error(message)
  e.statusCode = statusCode
  if (code) e.code = code
  throw e
}

const round4 = (n) => Math.round(n * 1e4) / 1e4
const nameKey = (name) => String(name || '').trim().toLowerCase()
const baseUnitOf = (row) => row.baseUnit || row.unit || 'pcs'

const toBaseQty = (item, ingredient) => {
  const baseUnit = baseUnitOf(ingredient)
  const { unit } = item
  if (unit === baseUnit) return Number(item.qty)
  if (unit === ingredient.unit) {
    return round4(Number(item.qty) * (Number(ingredient.conversionFactor) || 1))
  }
  return fail(400, `Satuan "${unit}" tidak dikenal untuk bahan "${ingredient.name}"`)
}

// The branch's rows for these names; an active one wins over an archived one.
const findDestination = async (names, toStore, transaction) => {
  const rows = await db.ingredient.findAll({
    where: {
      store: toStore,
      [db.Sequelize.Op.and]: db.Sequelize.where(
        db.Sequelize.fn('lower', db.Sequelize.fn('trim', db.Sequelize.col('name'))),
        { [db.Sequelize.Op.in]: names.map(nameKey) }
      )
    },
    order: [['id', 'ASC']],
    transaction
  })
  const byName = new Map()
  for (const row of rows) {
    const known = byName.get(nameKey(row.name))
    if (!known || (known.status !== 'active' && row.status === 'active')) {
      byName.set(nameKey(row.name), row)
    }
  }
  return byName
}

const assertSameUnit = (source, destination) => {
  if (destination && baseUnitOf(destination) !== source.baseUnit) {
    fail(
      409,
      `Satuan "${source.name}" di toko tujuan ${baseUnitOf(destination)}, di toko asal ${source.baseUnit}. Samakan dulu satuannya`,
      'INGREDIENT_UNIT_MISMATCH'
    )
  }
}

const move = (lines, { transfer, store, userId, transaction, notes, sign, target }) =>
  adjustIngredientStockBatch({
    items: lines.map((line) => ({
      ingredientId: target(line),
      qty: sign * Number(line.baseQty)
    })),
    store,
    referenceType: 'transfer',
    referenceId: transfer.id,
    notes,
    createdBy: userId,
    transaction
  })

async function sendIngredients({ transfer, items, userId, transaction }) {
  if (items.length === 0) return
  const ids = items.map((i) => Number(i.ingredientId)).sort((a, b) => a - b)
  if (new Set(ids).size !== ids.length) {
    fail(400, 'Satu bahan cukup ditulis sekali dalam satu pengiriman')
  }
  const rows = await db.ingredient.findAll({
    where: { id: ids, store: transfer.fromStore },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  const byId = new Map(rows.map((row) => [row.id, row]))
  if (byId.size !== ids.length) fail(404, 'Bahan tidak ditemukan di toko asal')

  const lines = items.map((item) => {
    const ingredient = byId.get(Number(item.ingredientId))
    const baseQty = toBaseQty(item, ingredient)
    checkQuantity(baseQty, ingredient)
    if (!(baseQty > 0)) fail(400, `Jumlah "${ingredient.name}" harus lebih dari 0`)
    return {
      stockTransfer: transfer.id,
      ingredient: ingredient.id,
      ingredientName: ingredient.name,
      qty: item.qty,
      unit: item.unit,
      baseQty,
      baseUnit: baseUnitOf(ingredient),
      unitCost: ingredientBaseUnitCost(ingredient),
      notes: item.notes || null
    }
  })
  // Told now rather than when the goods are already at the branch.
  const destination = await findDestination(lines.map((l) => l.ingredientName), transfer.toStore, transaction)
  for (const line of lines) {
    assertSameUnit({ name: line.ingredientName, baseUnit: line.baseUnit }, destination.get(nameKey(line.ingredientName)))
  }

  await db.stock_transfer_item.bulkCreate(lines, { transaction })
  await move(lines, {
    transfer,
    store: transfer.fromStore,
    userId,
    transaction,
    sign: -1,
    target: (line) => line.ingredient,
    notes: `Transfer sent to store ${transfer.toStore}`
  })
}

const createAtDestination = async (line, transfer, userId, transaction) => {
  const source = await db.ingredient.findByPk(line.ingredient, { paranoid: false, transaction })
  const category = source.category
    ? await db.ingredientCategory.findByPk(source.category, { transaction })
    : null
  // Categories belong to an outlet; only one the branch can see is reused.
  const own = category
    ? await db.ingredientCategory.findOne({
        where: { name: category.name, store: [transfer.toStore, null] },
        transaction
      })
    : null
  return db.ingredient.create(
    {
      store: transfer.toStore,
      name: line.ingredientName,
      category: own?.id ?? null,
      unit: source.unit,
      baseUnit: line.baseUnit,
      conversionFactor: source.conversionFactor,
      stock: 0,
      minStock: 0,
      costPrice: 0,
      status: 'active',
      createdBy: userId
    },
    { transaction }
  )
}

async function receiveIngredients({ transfer, lines, userId, transaction }) {
  if (lines.length === 0) return
  // Two deliveries of a new ingredient at once must not create it twice.
  await db.sequelize.query('SELECT pg_advisory_xact_lock(:space, :store)', {
    replacements: { space: 48001, store: transfer.toStore },
    transaction
  })
  const known = await findDestination(lines.map((l) => l.ingredientName), transfer.toStore, transaction)
  for (const line of lines) {
    const row =
      known.get(nameKey(line.ingredientName)) ||
      (await createAtDestination(line, transfer, userId, transaction))
    assertSameUnit({ name: line.ingredientName, baseUnit: line.baseUnit }, row)
    line.toIngredient = row.id
  }

  const rows = await db.ingredient.findAll({
    where: { id: lines.map((l) => l.toIngredient) },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const line of lines) {
    const row = byId.get(line.toIngredient)
    const qty = Number(line.baseQty)
    const cost = Number(line.unitCost)
    if (Number(row.stock) + qty > MAX_MAGNITUDE) {
      fail(422, `Stok "${row.name}" melebihi batas ${MAX_MAGNITUDE}`)
    }
    const changes = row.status === 'active' ? {} : { status: 'active' }
    if (cost > 0) {
      const average = averageCost(Number(row.stock), ingredientBaseUnitCost(row), qty, qty * cost)
      Object.assign(changes, ingredientCostColumns(average, row))
    }
    await row.update(changes, { transaction })
    await line.save({ transaction })
  }
  await move(lines, {
    transfer,
    store: transfer.toStore,
    userId,
    transaction,
    sign: 1,
    target: (line) => line.toIngredient,
    notes: `Transfer received from store ${transfer.fromStore}`
  })
}

// The goods come back at the cost they left with.
async function returnIngredients({ transfer, lines, userId, transaction }) {
  if (lines.length === 0) return
  const rows = await db.ingredient.findAll({
    where: { id: lines.map((l) => l.ingredient) },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const line of lines) {
    const row = byId.get(line.ingredient)
    if (!row) fail(409, `Bahan "${line.ingredientName}" sudah dihapus dari toko asal`)
    const cost = Number(line.unitCost)
    const current = ingredientBaseUnitCost(row)
    if (cost > 0 && Math.abs(cost - current) > 1e-8) {
      const qty = Number(line.baseQty)
      await row.update(
        ingredientCostColumns(averageCost(Number(row.stock), current, qty, qty * cost), row),
        { transaction }
      )
    }
  }
  await move(lines, {
    transfer,
    store: transfer.fromStore,
    userId,
    transaction,
    sign: 1,
    target: (line) => line.ingredient,
    notes: `Transfer cancelled, returned to store ${transfer.fromStore}`
  })
}

module.exports = { sendIngredients, receiveIngredients, returnIngredients }
