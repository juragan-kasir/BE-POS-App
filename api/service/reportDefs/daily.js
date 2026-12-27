'use strict'
const db = require('../../../db/models')
const { completedSaleSql } = require('../../../utils/completedSaleSql')
const { lineHppSql, refundLinesSql } = require('../../../utils/refundSql')
const { assertReportStore, getReportStores, storesLabel } = require('./getReportStore')
const { wasteTotals } = require('../salesFigures')
const { getStoreDayBounds, DEFAULT_TIMEZONE } = require('../../../utils/businessDate')

const defaultColumns = [
  { key: 'date', label: 'Tanggal', type: 'date', width: 14, align: 'left' },
  { key: 'totalTransaksi', label: 'Transaksi', type: 'number', width: 12, align: 'right' },
  { key: 'totalPenjualanKotor', label: 'Penjualan Kotor', type: 'currency', width: 18, align: 'right' },
  { key: 'diskon', label: 'Diskon', type: 'currency', width: 16, align: 'right' },
  { key: 'pajak', label: 'Pajak', type: 'currency', width: 16, align: 'right' },
  { key: 'serviceCharge', label: 'Service Charge', type: 'currency', width: 16, align: 'right' },
  { key: 'totalPenjualanBersih', label: 'Penjualan Bersih', type: 'currency', width: 18, align: 'right' },
  { key: 'totalHpp', label: 'HPP', type: 'currency', width: 18, align: 'right' },
  { key: 'qtyTanpaHpp', label: 'Qty tanpa HPP', type: 'number', width: 14, align: 'right' },
  { key: 'grossProfit', label: 'Laba Kotor', type: 'currency', width: 18, align: 'right' },
  { key: 'wasteValue', label: 'Bahan Dibuang', type: 'currency', width: 16, align: 'right' },
  { key: 'operationalExpense', label: 'Biaya Operasional', type: 'currency', width: 16, align: 'right' },
  { key: 'netProfit', label: 'Laba Bersih', type: 'currency', width: 18, align: 'right' },
  { key: 'totalCovers', label: 'Jumlah Tamu', type: 'number', width: 12, align: 'right' }
]

const totals = ['totalTransaksi', 'totalPenjualanKotor', 'diskon', 'pajak', 'serviceCharge', 'totalPenjualanBersih', 'totalHpp', 'qtyTanpaHpp', 'grossProfit', 'wasteValue', 'operationalExpense', 'netProfit', 'totalCovers']

const filename = () => 'laporan-harian'

const label = 'Laporan Harian'

const archetype = 'summary'
const layout = {
  kpis: ['totalTransaksi', 'totalPenjualanBersih', 'grossProfit', 'netProfit']
}

const getData = async (req) => {
  const store = assertReportStore(req)
  // PGA-11: aggregate the whole outlet set (a multi-outlet owner's
  // tenant); `store` is only the timezone / label outlet.
  const stores = getReportStores(req)
  const { startDate, endDate } = req.query
  const replacements = {}
  // Store-local business date: resolve timezone from location, fallback to DEFAULT_TIMEZONE.
  // For global super_admin without store, keep UTC (DEFAULT_TIMEZONE) and document limitation.
  let storeTimezone = DEFAULT_TIMEZONE
  if (store) {
    try {
      const loc = await db.location.findByPk(store, { attributes: ['timezone'] })
      if (loc?.timezone) storeTimezone = loc.timezone
    } catch {}
  }
  replacements.storeTimezone = storeTimezone
  // F6-09: a return can flip paymentStatus to 'refunded' after the sale —
  // the original sale must stay in gross figures; the return-side queries
  // below are what reduce it to a net figure, not this filter.
  // Cancelled/void orders are never active revenue, regardless of paymentStatus.
  let orderConditions = completedSaleSql('o.')

  if (stores.length) {
    orderConditions += ` AND o."store" IN (:storeIds)`
    replacements.storeIds = stores
  }
  if (startDate) {
    const startBounds = getStoreDayBounds(String(startDate).slice(0, 10), storeTimezone)
    orderConditions += ` AND o."createdAt" >= :startDate`
    replacements.startDate = startBounds.start
  }
  if (endDate) {
    const endBounds = getStoreDayBounds(String(endDate).slice(0, 10), storeTimezone)
    orderConditions += ` AND o."createdAt" <= :endDate`
    replacements.endDate = endBounds.end
  }

  const dailyOrders = await db.sequelize.query(
    `SELECT DATE(o."createdAt" AT TIME ZONE :storeTimezone) as tanggal,
            COUNT(*) as "totalTransaksi",
            COALESCE(SUM(o."subTotal"), 0) as "totalPenjualan",
            COALESCE(SUM(o."discountAmount"), 0) as "totalDiscount",
            COALESCE(SUM(o."taxAmount"), 0) as "totalTax",
            COALESCE(SUM(o."serviceChargeAmount"), 0) as "totalServiceCharge",
            COALESCE(SUM(o."totalQuantity"), 0) as "totalQty",
            COALESCE(SUM(o."totalCovers"), 0) as "totalCovers"
     FROM "order" o
     WHERE ${orderConditions}
     GROUP BY DATE(o."createdAt" AT TIME ZONE :storeTimezone)
     ORDER BY tanggal DESC`,
    { replacements, type: db.sequelize.QueryTypes.SELECT }
  )

  const rows = []
  {
    // F6-01: hppSnapshot is a PER-UNIT figure — it must be multiplied by
    // quantity, exactly like accountingService.computeOrderCogs already does
    // for the GL. Summing it alone silently understates COGS for every line
    // with quantity > 1. A NULL snapshot is an unknown cost (itemCostService):
    // it adds nothing to HPP — never the selling price, which reported a
    // 100 % food cost — and its quantity is reported as qtyTanpaHpp.
    const dailyHpp = await db.sequelize.query(
      `SELECT DATE(o."createdAt" AT TIME ZONE :storeTimezone) as tanggal,
              COALESCE(SUM(${lineHppSql()}), 0) as "totalHpp",
              COALESCE(SUM(oi."quantity") FILTER (WHERE oi."hppSnapshot" IS NULL), 0) as "qtyTanpaHpp"
       FROM order_item oi
       JOIN "order" o ON o.id = oi."order"
       WHERE ${orderConditions}
       GROUP BY DATE(o."createdAt" AT TIME ZONE :storeTimezone)`,
      { replacements, type: db.sequelize.QueryTypes.SELECT }
    )
    const hppMap = {}
    const qtyTanpaHppMap = {}
    for (const row of dailyHpp) {
      hppMap[row.tanggal] = Number(row.totalHpp || 0)
      qtyTanpaHppMap[row.tanggal] = Number(row.qtyTanpaHpp || 0)
    }

    // Archived (voided) expenses are out of the ledger and the dashboard too.
    let expenseConditions = `"status" = 'approved' AND "isActive" IS NOT FALSE AND "deletedAt" IS NULL`
    const expReplacements = { storeTimezone }
    if (stores.length) { expenseConditions += ` AND "store" IN (:storeIds)`; expReplacements.storeIds = stores }
    if (startDate) { expenseConditions += ` AND "date" >= :startDate`; expReplacements.startDate = replacements.startDate }
    if (endDate) { expenseConditions += ` AND "date" <= :endDate`; expReplacements.endDate = replacements.endDate }

    let dailyExpenses = []
    if (startDate || endDate || stores.length) {
      dailyExpenses = await db.sequelize.query(
        `SELECT DATE("date" AT TIME ZONE :storeTimezone) as tanggal, COALESCE(SUM("amount"), 0) as "totalExpense"
         FROM expense
         WHERE ${expenseConditions}
         GROUP BY DATE("date" AT TIME ZONE :storeTimezone)`,
        { replacements: expReplacements, type: db.sequelize.QueryTypes.SELECT }
      )
    }
    const expenseMap = {}
    for (const row of dailyExpenses) expenseMap[row.tanggal] = Number(row.totalExpense || 0)

    // F4: refund impact, sourced directly from approved sales_return_item
    // rows — the same line-item grain profitPerProduct.js's F6-03
    // reconciliation uses — never inferred from order.paymentStatus,
    // which cannot be trusted for this purpose (see the cashRegister.js
    // cash-ledger fix for why). Grouped by the return's own approval
    // date, independent of the underlying order's current status or date
    // (F6 §8: a January sale returned in February reduces February's
    // figures, not January's — matches this report's pre-existing
    // convention).
    let refundConditions = 'TRUE'
    let refundStore = ''
    const refundReplacements = { storeTimezone }
    if (stores.length) { refundStore = ' AND sr."store" IN (:storeIds)'; refundReplacements.storeIds = stores }
    if (startDate) { refundConditions += ` AND rl."approvedAt" >= :startDate`; refundReplacements.startDate = replacements.startDate }
    if (endDate) { refundConditions += ` AND rl."approvedAt" <= :endDate`; refundReplacements.endDate = replacements.endDate }

    // Whole-rupiah shares per return line, one row each (utils/refundSql.js),
    // aggregated apart from dailyOrders/dailyHpp so neither side's rows can
    // multiply the other's.
    const dailyRefunds = await db.sequelize.query(
      `SELECT DATE(rl."approvedAt" AT TIME ZONE :storeTimezone) as tanggal,
              COALESCE(SUM(rl.amount), 0) as "totalRefund",
              COALESCE(SUM(rl.net), 0) as "totalRefundNet",
              COALESCE(SUM(rl.tax), 0) as "totalRefundTax",
              COALESCE(SUM(rl.service), 0) as "totalRefundService",
              COALESCE(SUM(rl.hpp), 0) as "totalReturnedHpp"
       FROM ${refundLinesSql(refundStore)} rl
       WHERE ${refundConditions}
       GROUP BY DATE(rl."approvedAt" AT TIME ZONE :storeTimezone)`,
      { replacements: refundReplacements, type: db.sequelize.QueryTypes.SELECT }
    )
    const refundMap = {}
    const refundNetMap = {}
    const refundTaxMap = {}
    const refundServiceMap = {}
    const returnedHppMap = {}
    for (const row of dailyRefunds) {
      refundMap[row.tanggal] = Number(row.totalRefund || 0)
      refundNetMap[row.tanggal] = Number(row.totalRefundNet || 0)
      refundTaxMap[row.tanggal] = Number(row.totalRefundTax || 0)
      refundServiceMap[row.tanggal] = Number(row.totalRefundService || 0)
      returnedHppMap[row.tanggal] = Number(row.totalReturnedHpp || 0)
    }

    // Discarded ingredients lower the profit of the day they were discarded;
    // no money leaves the drawer, so they are not an expense.
    const { byDay: wasteMap } = await wasteTotals({
      start: replacements.startDate,
      end: replacements.endDate,
      stores,
      timezone: storeTimezone
    })

    // A day with only a refund, waste or an expense still has figures: leaving it
    // out made the period's profit higher than the dashboard's.
    const orderDays = new Set(dailyOrders.map((r) => r.tanggal))
    const otherDays = [...new Set([...Object.keys(refundMap), ...Object.keys(expenseMap), ...Object.keys(wasteMap)])]
      .filter((tanggal) => !orderDays.has(tanggal))
      .map((tanggal) => ({ tanggal }))
    const days = [...dailyOrders, ...otherDays].sort((a, b) =>
      String(b.tanggal).localeCompare(String(a.tanggal))
    )

    for (const row of days) {
      const tanggal = row.tanggal
      const totalPenjualan = Number(row.totalPenjualan || 0)
      const totalDiscount = Number(row.totalDiscount || 0)
      const totalRefund = refundMap[tanggal] || 0
      const netRevenue = totalPenjualan - totalDiscount - (refundNetMap[tanggal] || 0)
      // F6-03: net of the same approved returns' COGS reversal — the
      // returned units' original cost must not still count against a
      // period whose revenue no longer includes them.
      const totalHpp = (hppMap[tanggal] || 0) - (returnedHppMap[tanggal] || 0)
      const totalExpense = expenseMap[tanggal] || 0
      const grossProfit = netRevenue - totalHpp
      const wasteValue = wasteMap[tanggal] || 0
      const netProfit = grossProfit - wasteValue - totalExpense
      const foodCostPersen = totalPenjualan > 0 ? Math.round((totalHpp / totalPenjualan) * 10000) / 100 : 0
      rows.push({
        tanggal,
        date: tanggal,
        totalTransaksi: Number(row.totalTransaksi || 0),
        totalPenjualanKotor: totalPenjualan,
        diskon: totalDiscount,
        pajak: Number(row.totalTax || 0) - (refundTaxMap[tanggal] || 0),
        serviceCharge: Number(row.totalServiceCharge || 0) - (refundServiceMap[tanggal] || 0),
        operationalExpense: totalExpense,
        totalPenjualanBersih: netRevenue,
        totalRefund,
        totalHpp,
        qtyTanpaHpp: qtyTanpaHppMap[tanggal] || 0,
        foodCostPersen,
        grossProfit,
        wasteValue,
        netProfit,
        totalCovers: Number(row.totalCovers || 0)
      })
    }
  }

  const subtitleParts = []
  if (startDate) subtitleParts.push(new Date(startDate).toLocaleDateString('id-ID'))
  if (endDate) subtitleParts.push(new Date(endDate).toLocaleDateString('id-ID'))
  if (stores.length) subtitleParts.push(await storesLabel(stores))

  return {
    rows,
    title: label,
    subtitle: subtitleParts.join(' - ') || new Date().toLocaleDateString('id-ID')
  }
}

module.exports = { getData, defaultColumns, totals, filename, label, archetype, layout }
