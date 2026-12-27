'use strict'

const crypto = require('crypto')
const { Op } = require('sequelize')
const db = require('../../db/models')
const { isCountUnit } = require('../../utils/unit')
const { MAX_MAGNITUDE } = require('../../utils/decimalQuantityGuard')
const { adjustIngredientStockBatch } = require('./stockMutationService')
const { ingredientBaseUnitCost, ingredientCostColumns } = require('./itemCostService')
const { enqueueAccountingJob } = require('./accountingOutboxService')

// "Olah Bahan": 10 kg of beef, flour and ice become 140 meatballs today and
// 125 tomorrow. The quantity that came out is entered, never assumed, and
// the whole cost of the run (materials + grinding, gas, wages) is carried by
// the good pieces:
//
//   cost per piece = (Σ input qty × its average cost + extra costs) ÷ pieces
//
// The pieces go into the stock of an ingredient at the moving average, so a
// menu that uses 5 meatballs follows the real cost without editing recipes.

class ProcessingError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message)
    this.statusCode = statusCode
    this.code = code
    this.extra = extra
  }
}
const invalid = (message) => {
  throw new ProcessingError(400, 'PROCESSING_INVALID', message)
}

const round4 = (n) => Math.round(n * 1e4) / 1e4
const round8 = (n) => Math.round(n * 1e8) / 1e8
const factorOf = (row) => (Number(row.conversionFactor) > 0 ? Number(row.conversionFactor) : 1)

const checkQuantity = (qty, ingredient) => {
  if (Math.abs(qty - round4(qty)) > 1e-9) {
    invalid(`Jumlah "${ingredient.name}" maksimal 4 angka di belakang koma`)
  }
  if (isCountUnit(ingredient.baseUnit) && !Number.isInteger(qty)) {
    invalid(`Jumlah "${ingredient.name}" harus bilangan bulat (${ingredient.baseUnit})`)
  }
}

// Splits `total` over the outputs by quantity × weight. The last one takes
// what is left, so the parts always add up to the total.
const splitCost = (total, outputs) => {
  const shares = outputs.map((o) => o.qty * o.weight)
  const sum = shares.reduce((a, b) => a + b, 0)
  let left = total
  return outputs.map((_, i) => {
    const cost = i === outputs.length - 1 ? round8(left) : round8((total * shares[i]) / sum)
    left -= cost
    return cost
  })
}

// Moving average per base unit. Stock without a known cost carries nothing
// to average against.
const averageCost = (stock, unitCost, addedQty, addedCost) => {
  const before = Math.max(0, stock)
  if (!(unitCost > 0) || before === 0) return round8(addedCost / addedQty)
  return round8((before * unitCost + addedCost) / (before + addedQty))
}

const lockIngredients = async (ids, store, transaction) => {
  const rows = await db.ingredient.findAll({
    where: { id: ids, store },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const id of ids) {
    if (!byId.has(id)) {
      throw new ProcessingError(404, 'INGREDIENT_NOT_FOUND', 'Bahan tidak ditemukan di outlet ini')
    }
  }
  return byId
}

const requestHash = ({ processDate, inputs, outputs, extraCosts }) =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        processDate,
        inputs.map((l) => [l.ingredientId, l.qty]),
        outputs.map((l) => [l.ingredientId, l.qty, l.rejectQty, l.weight]),
        extraCosts.map((c) => [c.name, c.amount])
      ])
    )
    .digest('hex')

const findByKey = async (store, idempotencyKey, hash) => {
  if (!idempotencyKey) return null
  const existing = await db.ingredient_processing.findOne({ where: { store, idempotencyKey } })
  if (existing && existing.requestHash !== hash) {
    throw new ProcessingError(
      409,
      'IDEMPOTENCY_MISMATCH',
      'Olahan ini sudah tersimpan dengan isi yang berbeda. Muat ulang halaman.'
    )
  }
  return existing
}

const makeNumber = (processDate) =>
  `OLH-${processDate.replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`

/**
 * @returns {Promise<{ id: number, replayed: boolean, journalJob: object|null }>}
 */
async function createProcessing({ store, input, userId }) {
  const { processDate, inputs, outputs, extraCosts, notes, idempotencyKey, allowMissingCost } = input
  const ids = [...inputs, ...outputs].map((line) => line.ingredientId)
  if (new Set(ids).size !== ids.length) {
    invalid('Satu bahan hanya boleh dipakai sekali, sebagai bahan atau sebagai hasil')
  }
  const hash = requestHash(input)
  const replay = await findByKey(store, idempotencyKey, hash)
  if (replay) return { id: replay.id, replayed: true, journalJob: null }

  try {
    return await db.sequelize.transaction(async (transaction) => {
      const byId = await lockIngredients(ids, store, transaction)
      for (const line of [...inputs, ...outputs]) checkQuantity(line.qty, byId.get(line.ingredientId))
      for (const line of outputs) {
        const ingredient = byId.get(line.ingredientId)
        checkQuantity(line.rejectQty, ingredient)
        if (Number(ingredient.stock) + line.qty > MAX_MAGNITUDE) {
          invalid(`Stok "${ingredient.name}" melebihi batas ${MAX_MAGNITUDE}`)
        }
      }

      // A material without a price would make every piece look cheaper than
      // it is; the caller has to say it is free (water, ice from the tap).
      const unpriced = inputs
        .map((line) => byId.get(line.ingredientId))
        .filter((ingredient) => !(ingredientBaseUnitCost(ingredient) > 0))
      if (unpriced.length > 0 && !allowMissingCost) {
        throw new ProcessingError(
          409,
          'INGREDIENT_COST_MISSING',
          `Harga beli belum diisi: ${unpriced.map((i) => i.name).join(', ')}`,
          { ingredients: unpriced.map((i) => ({ id: i.id, name: i.name })) }
        )
      }

      const inputCosts = inputs.map((line) =>
        round8(line.qty * ingredientBaseUnitCost(byId.get(line.ingredientId)))
      )
      const materialCost = round8(inputCosts.reduce((a, b) => a + b, 0))
      const extraCost = extraCosts.reduce((a, b) => a + b.amount, 0)
      const outputCosts = splitCost(materialCost + extraCost, outputs)

      const header = await db.ingredient_processing.create(
        {
          store,
          processNo: makeNumber(processDate),
          processDate,
          materialCost,
          extraCost,
          extraCosts,
          notes: notes || null,
          idempotencyKey: idempotencyKey || null,
          requestHash: hash,
          createdBy: userId
        },
        { transaction }
      )

      const lineOf = (line, kind, cost) => {
        const ingredient = byId.get(line.ingredientId)
        const before = ingredientBaseUnitCost(ingredient)
        return {
          processingId: header.id,
          kind,
          ingredientId: ingredient.id,
          ingredientName: ingredient.name,
          qty: line.qty,
          baseUnit: ingredient.baseUnit || ingredient.unit || 'pcs',
          purchaseUnit: ingredient.unit || 'pcs',
          conversionFactor: factorOf(ingredient),
          cost,
          unitCost: round8(cost / line.qty),
          costBefore: before,
          costAfter:
            kind === 'output' && cost > 0
              ? averageCost(Number(ingredient.stock), before, line.qty, cost)
              : before
        }
      }
      const lines = [
        ...inputs.map((line, i) => ({ ...lineOf(line, 'input', inputCosts[i]), isMain: i === 0 })),
        ...outputs.map((line, i) => ({
          ...lineOf(line, 'output', outputCosts[i]),
          rejectQty: line.rejectQty,
          weight: line.weight
        }))
      ]
      await db.ingredient_processing_line.bulkCreate(lines, { transaction })

      await adjustIngredientStockBatch({
        items: lines.map((line) => ({
          ingredientId: line.ingredientId,
          qty: line.kind === 'input' ? -line.qty : line.qty
        })),
        store,
        referenceType: 'production',
        referenceId: header.id,
        notes: `Olah bahan ${header.processNo}`,
        createdBy: userId,
        transaction
      })
      for (const line of lines.filter((l) => l.kind === 'output' && l.cost > 0)) {
        const ingredient = byId.get(line.ingredientId)
        await ingredient.update(ingredientCostColumns(line.costAfter, ingredient), { transaction })
      }

      const journalJob = extraCost > 0
        ? await enqueueAccountingJob({
            jobType: 'ingredient_processing_journal',
            store,
            referenceType: 'ingredient_processing',
            referenceId: header.id,
            payload: {
              store,
              processingId: header.id,
              processNo: header.processNo,
              amount: extraCost,
              date: processDate,
              createdBy: userId
            },
            transaction
          })
        : null
      return { id: header.id, replayed: false, journalJob }
    })
  } catch (error) {
    // Two identical requests at once: the second one hits the unique key.
    if (error.name === 'SequelizeUniqueConstraintError') {
      const existing = await findByKey(store, idempotencyKey, hash)
      if (existing) return { id: existing.id, replayed: true, journalJob: null }
    }
    throw error
  }
}

/**
 * Undoes a run that was entered wrongly. Only while nothing has touched the
 * pieces since: once some are sold their cost is already in the sales.
 */
async function cancelProcessing({ where, reason, userId }) {
  return db.sequelize.transaction(async (transaction) => {
    const header = await db.ingredient_processing.findOne({
      where,
      transaction,
      lock: transaction.LOCK.UPDATE
    })
    if (!header) throw new ProcessingError(404, 'PROCESSING_NOT_FOUND', 'Olahan tidak ditemukan')
    if (header.status !== 'completed') {
      throw new ProcessingError(409, 'INVALID_STATE', 'Olahan ini sudah dibatalkan')
    }
    const lines = await db.ingredient_processing_line.findAll({
      where: { processingId: header.id },
      order: [['id', 'ASC']],
      transaction
    })
    const byId = await lockIngredients(lines.map((l) => l.ingredientId), header.store, transaction)

    for (const line of lines.filter((l) => l.kind === 'output')) {
      const own = await db.stock_history.max('id', {
        where: {
          ingredient: line.ingredientId,
          referenceType: 'production',
          referenceId: header.id
        },
        transaction
      })
      const later = await db.stock_history.count({
        where: { ingredient: line.ingredientId, id: { [Op.gt]: own } },
        transaction
      })
      if (later > 0) {
        throw new ProcessingError(
          409,
          'PROCESSING_OUTPUT_USED',
          `Stok "${line.ingredientName}" sudah berubah setelah olahan ini. Koreksi selisihnya lewat Stok Opname.`
        )
      }
    }

    // Costs first: the average needs the stock from before the return.
    for (const line of lines) {
      const ingredient = byId.get(line.ingredientId)
      const current = ingredientBaseUnitCost(ingredient)
      let next = current
      if (line.kind === 'input') {
        if (line.cost > 0) next = averageCost(Number(ingredient.stock), current, line.qty, line.cost)
      } else if (Math.abs(current - line.costAfter) < 1e-6) {
        // Unless the price was edited by hand since.
        next = line.costBefore
      }
      if (next !== current) {
        await ingredient.update(ingredientCostColumns(next, ingredient), { transaction })
      }
    }
    await adjustIngredientStockBatch({
      items: lines.map((line) => ({
        ingredientId: line.ingredientId,
        qty: line.kind === 'input' ? line.qty : -line.qty
      })),
      store: header.store,
      referenceType: 'production_reversal',
      referenceId: header.id,
      notes: `Batal olah bahan ${header.processNo}: ${reason}`,
      createdBy: userId,
      transaction
    })
    await header.update(
      { status: 'cancelled', cancelReason: reason, cancelledAt: new Date(), cancelledBy: userId },
      { transaction }
    )
    const journalJob = header.extraCost > 0
      ? await enqueueAccountingJob({
          jobType: 'ingredient_processing_reversal',
          store: header.store,
          referenceType: 'ingredient_processing',
          referenceId: header.id,
          payload: { store: header.store, processingId: header.id, createdBy: userId },
          transaction
        })
      : null
    return { header, journalJob }
  })
}

// What one run yielded: pieces per purchase unit of the main material.
const describeProcessing = (row) => {
  const json = row.toJSON()
  const lines = [...(json.lines || [])].sort((a, b) => a.id - b.id)
  const inputs = lines.filter((l) => l.kind === 'input')
  const outputs = lines.filter((l) => l.kind === 'output')
  const main = inputs.find((l) => l.isMain) || null
  const goodQty = round4(outputs.reduce((sum, l) => sum + l.qty, 0))
  const rejectQty = round4(outputs.reduce((sum, l) => sum + l.rejectQty, 0))
  const mainQty = main ? main.qty / factorOf(main) : 0
  const totalCost = round8(json.materialCost + json.extraCost)
  delete json.lines
  delete json.requestHash
  return {
    ...json,
    inputs,
    outputs,
    totalCost,
    goodQty,
    rejectQty,
    mainQty: round4(mainQty),
    mainUnit: main?.purchaseUnit ?? null,
    yieldPerUnit: mainQty > 0 ? round4(goodQty / mainQty) : null,
    costPerPiece: goodQty > 0 ? round8(totalCost / goodQty) : null
  }
}

// Runs of the same material into the same results, next to each other:
// average, lowest and highest yield, and what a piece cost.
const summarize = (runs) => {
  const groups = new Map()
  for (const run of runs) {
    const main = run.inputs.find((l) => l.isMain)
    if (!main || run.yieldPerUnit === null) continue
    const outputIds = run.outputs.map((l) => l.ingredientId).sort((a, b) => a - b)
    const key = `${main.ingredientId}|${run.mainUnit}|${outputIds.join(',')}`
    const group = groups.get(key) || {
      key,
      mainIngredientId: main.ingredientId,
      mainName: main.ingredientName,
      mainUnit: run.mainUnit,
      outputs: run.outputs.map((l) => ({ ingredientId: l.ingredientId, name: l.ingredientName })),
      outputUnit: run.outputs[0].baseUnit,
      runs: 0,
      mainQty: 0,
      goodQty: 0,
      rejectQty: 0,
      totalCost: 0,
      minYield: Infinity,
      maxYield: -Infinity
    }
    group.runs += 1
    group.mainQty = round4(group.mainQty + run.mainQty)
    group.goodQty = round4(group.goodQty + run.goodQty)
    group.rejectQty = round4(group.rejectQty + run.rejectQty)
    group.totalCost = round8(group.totalCost + run.totalCost)
    group.minYield = Math.min(group.minYield, run.yieldPerUnit)
    group.maxYield = Math.max(group.maxYield, run.yieldPerUnit)
    groups.set(key, group)
  }
  return [...groups.values()].map((group) => ({
    ...group,
    avgYield: round4(group.goodQty / group.mainQty),
    costPerPiece: round8(group.totalCost / group.goodQty)
  }))
}

module.exports = {
  ProcessingError,
  createProcessing,
  cancelProcessing,
  describeProcessing,
  summarize,
  splitCost,
  averageCost,
  checkQuantity
}
