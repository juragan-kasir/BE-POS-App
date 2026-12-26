'use strict'
const db = require('../../../db/models')
const { assertReportStore, getReportStores, storesLabel } = require('./getReportStore')
const { getStoreFilterRange } = require('../../../utils/businessDate')
const { resolveStoreTimezone } = require('../../../utils/storeTimezone')
const { completedSaleSql, approvedReturnExistsSql } = require('../../../utils/completedSaleSql')

const defaultColumns = [
  { key: 'cashier', label: 'Kasir', type: 'string', width: 22, align: 'left' },
  { key: 'totalSales', label: 'Total Penjualan', type: 'currency', width: 20, align: 'right' },
  { key: 'transactions', label: 'Transaksi', type: 'number', width: 14, align: 'right' },
  { key: 'avgTransaction', label: 'Rata-rata Transaksi', type: 'currency', width: 20, align: 'right' },
  { key: 'itemsSold', label: 'Item Terjual', type: 'number', width: 14, align: 'right' },
  { key: 'accuracyRate', label: 'Akurasi', type: 'percent', width: 12, align: 'right' }
]
const totals = ['totalSales', 'transactions', 'itemsSold']
const filename = () => 'kinerja-kasir'
const label = 'Kinerja Kasir'
const NO_CASHIER = 'Tanpa kasir'

const select = (sql, replacements) =>
  db.sequelize.query(sql, { replacements, type: db.sequelize.QueryTypes.SELECT })

// Kinerja Kasir is computed from live orders. It used to read
// kasir_performance, a table filled only by performanceAggregation, which
// nothing ever calls — so the report (FE-POS Laporan Lanjutan "Kasir" +
// export) was always empty.
//
// Figures use the Ringkasan Penjualan (reportDefs/sales.js) definitions so the
// per-cashier totals add up to that report:
// - sales = order.totalPrice of completed sales (createdAt in the period)
//   minus refundAmount of approved returns (approvedAt in the period),
//   charged to the cashier of the returned order;
// - the period is in the outlet's timezone (filter / startDate / endDate);
// - accuracy = share of the cashier's transactions with no approved return.
const getData = async (req) => {
  const store = assertReportStore(req)
  // PGA-11: aggregate the whole outlet set (a multi-outlet owner's tenant).
  const stores = getReportStores(req)
  const { startDate, endDate, filter } = req.query
  const range = getStoreFilterRange(
    { filter, startDate, endDate },
    await resolveStoreTimezone(store)
  )

  const replacements = {}
  let scope = ''
  if (stores.length) {
    scope += ' AND o."store" IN (:storeIds)'
    replacements.storeIds = stores
  }
  let returnScope = scope.replace('o."store"', 'sr."store"')
  if (range?.start) {
    scope += ' AND o."createdAt" >= :start'
    returnScope += ' AND sr."approvedAt" >= :start'
    replacements.start = range.start
  }
  if (range?.end) {
    scope += ' AND o."createdAt" <= :end'
    returnScope += ' AND sr."approvedAt" <= :end'
    replacements.end = range.end
  }

  const [salesRows, refundRows] = await Promise.all([
    select(
      `SELECT o."cashierId" AS "cashierId",
              MAX(o."cashierName") AS "cashierName",
              COALESCE(SUM(o."totalPrice"), 0)::bigint AS sales,
              COUNT(*)::int AS transactions,
              COALESCE(SUM(o."totalQuantity"), 0) AS "itemsSold",
              COUNT(*) FILTER (WHERE ${approvedReturnExistsSql('o.')})::int AS returned
         FROM "order" o
        WHERE ${completedSaleSql('o.')} AND o."deletedAt" IS NULL${scope}
        GROUP BY o."cashierId"`,
      replacements
    ),
    select(
      `SELECT o."cashierId" AS "cashierId",
              MAX(o."cashierName") AS "cashierName",
              COALESCE(SUM(sr."refundAmount"), 0)::bigint AS refunds
         FROM sales_return sr
         JOIN "order" o ON o.id = sr."order"
        WHERE sr.status = 'approved' AND sr."approvedAt" IS NOT NULL AND sr."deletedAt" IS NULL${returnScope}
        GROUP BY o."cashierId"`,
      replacements
    )
  ])

  const byCashier = new Map()
  const entry = (r) => {
    const key = r.cashierId == null ? 'none' : String(r.cashierId)
    if (!byCashier.has(key)) {
      byCashier.set(key, {
        cashierId: r.cashierId == null ? null : Number(r.cashierId),
        cashierName: r.cashierName || null,
        sales: 0,
        refunds: 0,
        transactions: 0,
        itemsSold: 0,
        returned: 0
      })
    }
    const e = byCashier.get(key)
    if (!e.cashierName && r.cashierName) e.cashierName = r.cashierName
    return e
  }
  for (const r of salesRows) {
    const e = entry(r)
    e.sales = Number(r.sales || 0)
    e.transactions = Number(r.transactions || 0)
    e.itemsSold = Number(r.itemsSold || 0)
    e.returned = Number(r.returned || 0)
  }
  for (const r of refundRows) entry(r).refunds = Number(r.refunds || 0)

  const userIds = [...byCashier.values()].map((e) => e.cashierId).filter((id) => id != null)
  const users = userIds.length
    ? await db.user.findAll({ where: { id: userIds }, attributes: ['id', 'fullName', 'userName'], paranoid: false })
    : []
  const names = new Map(users.map((u) => [u.id, u.fullName || u.userName]))

  const rows = [...byCashier.values()].map((e) => {
    const totalSales = e.sales - e.refunds
    return {
      cashierId: e.cashierId,
      cashier: (e.cashierId != null && names.get(e.cashierId)) || e.cashierName || NO_CASHIER,
      totalSales,
      transactions: e.transactions,
      avgTransaction: e.transactions > 0 ? Math.round(totalSales / e.transactions) : 0,
      itemsSold: e.itemsSold,
      accuracyRate:
        e.transactions > 0
          ? Math.round(((e.transactions - e.returned) / e.transactions) * 10000) / 100
          : 100
    }
  })
  rows.sort((a, b) => b.totalSales - a.totalSales || b.transactions - a.transactions)

  const PERIOD_LABELS = { today: 'Hari ini', weekly: 'Minggu ini', monthly: 'Bulan ini' }
  const subtitleParts = []
  if (PERIOD_LABELS[filter]) subtitleParts.push(PERIOD_LABELS[filter])
  else {
    if (startDate) subtitleParts.push(new Date(startDate).toLocaleDateString('id-ID'))
    if (endDate) subtitleParts.push(new Date(endDate).toLocaleDateString('id-ID'))
  }
  if (stores.length) subtitleParts.push(await storesLabel(stores))

  return {
    rows,
    title: label,
    subtitle: subtitleParts.join(' - ') || 'Semua periode'
  }
}

const archetype = 'roster'
const layout = {}

module.exports = { getData, defaultColumns, totals, filename, label, archetype, layout }
