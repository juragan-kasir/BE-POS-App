const { Op } = require('sequelize')
const db = require('../../db/models')
const { createAudit } = require('../../utils/auditLog')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { resolveStoreId, storeTenantId, tenantStoreWhere } = require('../../utils/tenantScope')
const { withDeadlockRetry } = require('../../utils/deadlockRetry')
const { attemptJob, recordImmediateAttempt } = require('../service/accountingOutboxService')
const {
  receiveConsignment,
  settleConsignment,
  cancelConsignment,
  outletStock
} = require('../service/consignmentService')

const include = [
  {
    model: db.consignment_item,
    as: 'items',
    include: [{ model: db.product, as: 'productData', attributes: ['id', 'price', 'stock', 'unit'] }]
  },
  { model: db.location, as: 'storeData', attributes: ['id', 'name'] }
]

const failure = (res, error) => {
  if (error.statusCode && error.statusCode < 500) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.extra || {})
    })
  }
  console.error('Consignment:', error)
  return res.status(500).json({ success: false, message: 'Internal server error' })
}

const describe = async (row) => ({
  id: row.id,
  store: row.store,
  storeName: row.storeData?.name || null,
  consignNo: row.consignNo,
  consignorName: row.consignorName,
  receivedDate: row.receivedDate,
  status: row.status,
  paidAmount: row.paidAmount,
  paymentMethod: row.paymentMethod,
  settledAt: row.settledAt,
  carriedFromId: row.carriedFromId,
  notes: row.notes,
  items: await Promise.all(
    [...row.items]
      .sort((a, b) => a.id - b.id)
      .map(async (i) => {
        // Open: what the cashier has not sold yet. Closed: what was counted.
        const inSystem =
          row.status === 'open' ? Math.max(0, await outletStock(i.productData, row.store)) : null
        const gone = row.status === 'settled' ? i.qtyIn - i.qtyLeft : null
        return {
          productId: i.productId,
          name: i.productName,
          price: Number(i.productData?.price) || 0,
          unitCost: i.unitCost,
          qtyIn: i.qtyIn,
          qtyRemaining: inSystem,
          qtySold: row.status === 'open' ? i.qtyIn - inSystem : gone === null ? null : gone - i.qtyMissing,
          qtyLeft: i.qtyLeft,
          qtyMissing: i.qtyMissing
        }
      })
  )
})

const load = async (id) => describe(await db.consignment.findByPk(id, { include }))

const audit = async (req, action, id, store, text) =>
  createAudit(req, action, 'consignment', id, text, undefined, undefined, undefined, await storeTenantId(store))

const todayAt = async (store) => getStoreLocalDate(await resolveStoreTimezone(store))

exports.list = async (req, res) => {
  try {
    const store = resolveStoreId(req)
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20))
    const scope = await tenantStoreWhere(req, store ? { [Op.and]: [{ store }] } : {})
    const where = ['open', 'settled', 'cancelled'].includes(req.query.status)
      ? { ...scope, status: req.query.status }
      : scope
    const [{ count, rows }, names] = await Promise.all([
      db.consignment.findAndCountAll({
        where,
        include,
        distinct: true,
        order: [['id', 'DESC']],
        limit,
        offset: (page - 1) * limit
      }),
      db.consignment.findAll({
        where: scope,
        attributes: [[db.sequelize.fn('DISTINCT', db.sequelize.col('consignorName')), 'name']],
        order: [[db.sequelize.col('consignorName'), 'ASC']],
        limit: 200,
        raw: true
      })
    ])
    return res.status(200).json({
      success: true,
      data: await Promise.all(rows.map(describe)),
      consignors: names.map((n) => n.name),
      pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) }
    })
  } catch (error) {
    return failure(res, error)
  }
}

exports.create = async (req, res) => {
  try {
    const store = Number(resolveStoreId(req)) || null
    if (!store) return res.status(400).json({ success: false, message: 'Store is required' })
    const { id, replayed } = await withDeadlockRetry(async () =>
      receiveConsignment({ store, date: await todayAt(store), input: req.body, userId: req.user?.id })
    )
    const data = await load(id)
    if (!replayed) await audit(req, 'create', id, store, `Terima titipan ${data.consignNo} dari ${data.consignorName}`)
    return res.status(replayed ? 200 : 201).json({ success: true, data })
  } catch (error) {
    return failure(res, error)
  }
}

const scopedId = async (req) =>
  tenantStoreWhere(req, { id: /^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0 })

exports.settle = async (req, res) => {
  try {
    const where = await scopedId(req)
    const found = await db.consignment.findOne({ where, attributes: ['store'] })
    const date = await todayAt(found?.store)
    const { id, journalJob } = await withDeadlockRetry(() =>
      settleConsignment({ where, input: req.body, date, userId: req.user?.id })
    )
    if (journalJob) {
      const result = await attemptJob(journalJob)
      await recordImmediateAttempt(journalJob, result)
      if (!result.ok) console.error('Consignment journal deferred to retry queue:', result.error)
    }
    const data = await load(id)
    await audit(req, 'update', id, data.store, `Tutup titipan ${data.consignNo}, dibayar ${data.paidAmount}`)
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return failure(res, error)
  }
}

exports.cancel = async (req, res) => {
  try {
    const where = await scopedId(req)
    const header = await withDeadlockRetry(() => cancelConsignment({ where, userId: req.user?.id }))
    await audit(req, 'cancel', header.id, header.store, `Batal titipan ${header.consignNo}`)
    return res.status(200).json({ success: true, data: await load(header.id) })
  } catch (error) {
    return failure(res, error)
  }
}
