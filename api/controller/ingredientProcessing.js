const { Op } = require('sequelize')
const db = require('../../db/models')
const { createAudit } = require('../../utils/auditLog')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { resolveStoreId, storeTenantId, tenantStoreWhere } = require('../../utils/tenantScope')
const { withDeadlockRetry } = require('../../utils/deadlockRetry')
const { attemptJob, recordImmediateAttempt } = require('../service/accountingOutboxService')
const { recipeCosting, recipeYield } = require('../service/itemCostService')
const {
  createProcessing,
  cancelProcessing,
  describeProcessing,
  summarize
} = require('../service/ingredientProcessingService')

const DATE = /^\d{4}-\d{2}-\d{2}$/
const withLines = [
  { model: db.ingredient_processing_line, as: 'lines' },
  { model: db.location, as: 'storeData', attributes: ['id', 'name'] }
]

const fail = (res, error) => {
  if (error.statusCode && error.statusCode < 500) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.extra || {})
    })
  }
  console.error('Ingredient processing:', error)
  return res.status(500).json({ success: false, message: 'Internal server error' })
}

const postJournal = async (job) => {
  if (!job) return
  const result = await attemptJob(job)
  await recordImmediateAttempt(job, result)
  if (!result.ok) console.error('Processing journal deferred to retry queue:', result.error)
}

const findOne = async (req, id) => {
  if (!/^\d+$/.test(String(id))) return null
  return db.ingredient_processing.findOne({
    where: await tenantStoreWhere(req, { id }),
    include: withLines
  })
}

const notFound = (res) =>
  res.status(404).json({ success: false, code: 'PROCESSING_NOT_FOUND', message: 'Olahan tidak ditemukan' })

// Menus that use one of the results, at today's cost.
const menusUsing = async (ingredientIds, store) => {
  const used = await db.bom_line.findAll({
    where: { ingredientId: ingredientIds },
    attributes: ['bomHeaderId'],
    raw: true
  })
  if (used.length === 0) return []
  const recipes = await db.bom_header.findAll({
    where: { id: [...new Set(used.map((l) => l.bomHeaderId))], store, status: 'active' },
    include: [
      {
        model: db.bom_line,
        as: 'lines',
        include: [{ model: db.ingredient, as: 'ingredientData' }]
      },
      { model: db.product, as: 'productData', attributes: ['id', 'nameProduct', 'price', 'costPrice'] }
    ]
  })
  return recipes
    .filter((recipe) => recipe.productData)
    .map((recipe) => {
      const costing = recipeCosting({
        lines: recipe.lines,
        ingredientById: new Map(recipe.lines.map((l) => [l.ingredientId, l.ingredientData])),
        yieldQty: recipeYield(recipe),
        estimate: recipe.productData.costPrice,
        price: recipe.productData.price
      })
      return {
        productId: recipe.productData.id,
        name: recipe.productData.nameProduct,
        price: Number(recipe.productData.price) || 0,
        status: costing.status,
        hpp: costing.hppPerPortion,
        profit: costing.grossProfit,
        marginPercent: costing.marginPercent
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

exports.list = async (req, res) => {
  try {
    const store = resolveStoreId(req)
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10))
    const { startDate, endDate, status } = req.query

    const where = await tenantStoreWhere(req, store ? { [Op.and]: [{ store }] } : {})
    const range = {}
    if (DATE.test(startDate)) range[Op.gte] = startDate
    if (DATE.test(endDate)) range[Op.lte] = endDate
    if (DATE.test(startDate) || DATE.test(endDate)) where.processDate = range

    const listWhere = ['completed', 'cancelled'].includes(status) ? { ...where, status } : where
    const [{ count, rows }, completed] = await Promise.all([
      db.ingredient_processing.findAndCountAll({
        where: listWhere,
        include: withLines,
        distinct: true,
        order: [
          ['processDate', 'DESC'],
          ['id', 'DESC']
        ],
        limit,
        offset: (page - 1) * limit
      }),
      db.ingredient_processing.findAll({
        where: { ...where, status: 'completed' },
        include: withLines.slice(0, 1),
        order: [['id', 'DESC']],
        limit: 1000
      })
    ])
    return res.status(200).json({
      success: true,
      data: rows.map(describeProcessing),
      summary: summarize(completed.map(describeProcessing)),
      pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) }
    })
  } catch (error) {
    return fail(res, error)
  }
}

exports.detail = async (req, res) => {
  try {
    const row = await findOne(req, req.params.id)
    if (!row) return notFound(res)
    const data = describeProcessing(row)
    data.menus = await menusUsing(data.outputs.map((l) => l.ingredientId), row.store)
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return fail(res, error)
  }
}

exports.create = async (req, res) => {
  try {
    const store = Number(resolveStoreId(req)) || null
    if (!store) return res.status(400).json({ success: false, message: 'Store is required' })
    const today = getStoreLocalDate(await resolveStoreTimezone(store))
    const processDate = req.body.processDate || today
    if (Number.isNaN(Date.parse(processDate)) || processDate > today) {
      return res.status(400).json({
        success: false,
        code: 'PROCESSING_INVALID',
        message: 'Tanggal olahan tidak boleh lewat dari hari ini'
      })
    }

    const { id, replayed, journalJob } = await withDeadlockRetry(() =>
      createProcessing({ store, input: { ...req.body, processDate }, userId: req.user?.id })
    )
    await postJournal(journalJob)
    const row = await db.ingredient_processing.findByPk(id, { include: withLines })
    if (!replayed) {
      await createAudit(
        req,
        'create',
        'ingredient_processing',
        id,
        `Olah bahan ${row.processNo}`,
        undefined,
        undefined,
        undefined,
        await storeTenantId(store)
      )
    }
    return res.status(replayed ? 200 : 201).json({ success: true, data: describeProcessing(row) })
  } catch (error) {
    return fail(res, error)
  }
}

exports.cancel = async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return notFound(res)
    const where = await tenantStoreWhere(req, { id: req.params.id })
    const { reason } = req.body
    const { header, journalJob } = await withDeadlockRetry(() =>
      cancelProcessing({ where, reason, userId: req.user?.id })
    )
    await postJournal(journalJob)
    await createAudit(
      req,
      'cancel',
      'ingredient_processing',
      header.id,
      `Batal olah bahan ${header.processNo}: ${reason}`,
      undefined,
      undefined,
      undefined,
      await storeTenantId(header.store)
    )
    const row = await db.ingredient_processing.findByPk(header.id, { include: withLines })
    return res.status(200).json({ success: true, data: describeProcessing(row) })
  } catch (error) {
    return fail(res, error)
  }
}
