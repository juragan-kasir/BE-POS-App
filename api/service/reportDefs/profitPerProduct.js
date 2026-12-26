'use strict'
const db = require('../../../db/models')
const { completedSaleSql } = require('../../../utils/completedSaleSql')
const { lineHppSql, refundLinesSql, step } = require('../../../utils/refundSql')
const { assertReportStore, getReportStores, storesLabel } = require('./getReportStore')
const { DEFAULT_TIMEZONE, getStoreDayBounds } = require('../../../utils/businessDate')

const defaultColumns = [
  { key: 'productName', label: 'Produk', type: 'string', width: 28, align: 'left' },
  { key: 'qtySold', label: 'Qty Terjual', type: 'number', width: 14, align: 'right' },
  { key: 'totalSales', label: 'Total Penjualan', type: 'currency', width: 20, align: 'right' },
  { key: 'totalHpp', label: 'HPP', type: 'currency', width: 20, align: 'right' },
  { key: 'qtyTanpaHpp', label: 'Qty tanpa HPP', type: 'number', width: 14, align: 'right' },
  { key: 'profit', label: 'Laba', type: 'currency', width: 20, align: 'right' },
  { key: 'margin', label: 'Margin', type: 'percent', width: 12, align: 'right' }
]
const totals = ['qtySold', 'totalSales', 'totalHpp', 'qtyTanpaHpp', 'profit']
const filename = () => 'laba-per-produk'
const label = 'Laba per Produk'

const getData = async (req) => {
  const store = assertReportStore(req)
  // PGA-11: aggregate the whole outlet set (a multi-outlet owner's
  // tenant); `store` is only the timezone / label outlet.
  const stores = getReportStores(req)
  const { startDate, endDate } = req.query
  const replacements = {}
  // F6-09: a return can flip paymentStatus to 'refunded' after the sale —
  // the original sale must stay in gross figures; the return's own line
  // items (below) are what reduce it to a net figure, not this filter.
  // Cancelled/void orders are never active revenue, regardless of paymentStatus.
  let orderConditions = completedSaleSql('o.')

  if (stores.length) {
    orderConditions += ` AND o."store" IN (:storeIds)`
    replacements.storeIds = stores
  }
  // Store-local day windows (same contract as the HTTP report controllers):
  // date bounds must not depend on the server machine's timezone — the old
  // setHours(23, 59, 59, 999) dropped 00:00-07:00 WIB sales from the window.
  let storeTimezone = DEFAULT_TIMEZONE
  if (store) {
    try {
      const loc = await db.location.findByPk(store, { attributes: ['timezone'] })
      if (loc?.timezone) storeTimezone = loc.timezone
    } catch {}
  }
  const startBounds = startDate
    ? getStoreDayBounds(String(startDate).slice(0, 10), storeTimezone)
    : null
  const endBounds = endDate
    ? getStoreDayBounds(String(endDate).slice(0, 10), storeTimezone)
    : null
  if (startBounds) {
    orderConditions += ` AND o."createdAt" >= :startDate`
    replacements.startDate = startBounds.start
  } else {
    // No lower bound given — default to 90 days back instead of scanning
    // the full order/order_item history, which grows unbounded over the
    // life of the store.
    const defaultStart = endBounds ? new Date(endBounds.start) : new Date()
    defaultStart.setDate(defaultStart.getDate() - 90)
    orderConditions += ` AND o."createdAt" >= :startDate`
    replacements.startDate = defaultStart
  }
  if (endBounds) {
    orderConditions += ` AND o."createdAt" <= :endDate`
    replacements.endDate = endBounds.end
  }

  // Line figures in whole rupiah (utils/refundSql.js): the order's discount
  // is shared over its lines by their price, so Σ products = the daily
  // report's sales after discount; HPP is unit cost × quantity per line.
  const grossRows = await db.sequelize.query(
    `SELECT l."product" as "productId",
            COALESCE(MAX(l."productName"), 'Unknown') as "productName",
            COALESCE(SUM(l."quantity"), 0) as "qtySold",
            COALESCE(SUM(l."totalPrice"), 0) as "grossSales",
            COALESCE(SUM(${step('l."priceCum"', 'l."totalPrice"', 'l."discountAmount"', 'l."subTotal"')}), 0) as "discount",
            COALESCE(SUM(${lineHppSql('l.')}), 0) as "grossHpp",
            COALESCE(SUM(l."quantity") FILTER (WHERE l."hppSnapshot" IS NULL), 0) as "qtyTanpaHpp"
     FROM (
       SELECT oi."product", oi."productName", oi."quantity", oi."totalPrice", oi."hppSnapshot",
              COALESCE(o."discountAmount", 0) as "discountAmount", o."subTotal",
              SUM(oi."totalPrice") OVER (PARTITION BY oi."order" ORDER BY oi.id) as "priceCum"
       FROM order_item oi
       JOIN "order" o ON o.id = oi."order"
       WHERE ${orderConditions}
     ) l
     GROUP BY l."product"`,
    { replacements, type: db.sequelize.QueryTypes.SELECT }
  )

  // Approved returns, by their own approval date, aggregated apart from the
  // sales above so neither side's rows can multiply the other's.
  let returnConditions = 'TRUE'
  const returnReplacements = {}
  let returnStore = ''
  if (stores.length) {
    returnStore = ' AND sr."store" IN (:storeIds)'
    returnReplacements.storeIds = stores
  }
  if (replacements.startDate) {
    returnConditions += ` AND rl."approvedAt" >= :startDate`
    returnReplacements.startDate = replacements.startDate
  }
  if (replacements.endDate) {
    returnConditions += ` AND rl."approvedAt" <= :endDate`
    returnReplacements.endDate = replacements.endDate
  }

  const returnRows = await db.sequelize.query(
    `SELECT rl."product" as "productId",
            COALESCE(MAX(rl."productName"), 'Unknown') as "productName",
            COALESCE(SUM(rl.net), 0) as "returnedRevenue",
            COALESCE(SUM(rl.hpp), 0) as "returnedHpp"
     FROM ${refundLinesSql(returnStore)} rl
     WHERE ${returnConditions}
     GROUP BY rl."product"`,
    { replacements: returnReplacements, type: db.sequelize.QueryTypes.SELECT }
  )

  // Union by productId — a return approved inside the requested period
  // whose original sale falls outside it must still reduce that product's
  // reported profit for this period, not be silently dropped.
  const byProduct = new Map()
  for (const r of grossRows) {
    byProduct.set(r.productId, {
      productId: r.productId,
      productName: r.productName,
      qtySold: Number(r.qtySold || 0),
      grossSales: Number(r.grossSales || 0) - Number(r.discount || 0),
      grossHpp: Number(r.grossHpp || 0),
      // Units sold with an unknown cost (NULL hppSnapshot): their HPP is
      // missing from totalHpp, so this product's profit is overstated.
      qtyTanpaHpp: Number(r.qtyTanpaHpp || 0),
      returnedRevenue: 0,
      returnedHpp: 0
    })
  }
  for (const r of returnRows) {
    const existing = byProduct.get(r.productId)
    if (existing) {
      existing.returnedRevenue = Number(r.returnedRevenue || 0)
      existing.returnedHpp = Number(r.returnedHpp || 0)
    } else {
      byProduct.set(r.productId, {
        productId: r.productId,
        productName: r.productName,
        qtySold: 0,
        grossSales: 0,
        grossHpp: 0,
        qtyTanpaHpp: 0,
        returnedRevenue: Number(r.returnedRevenue || 0),
        returnedHpp: Number(r.returnedHpp || 0)
      })
    }
  }

  const mapRows = Array.from(byProduct.values()).map((r) => {
    const totalSales = r.grossSales - r.returnedRevenue
    const totalHpp = r.grossHpp - r.returnedHpp
    const profit = totalSales - totalHpp
    return {
      productId: r.productId,
      productName: r.productName,
      qtySold: r.qtySold,
      totalSales,
      totalHpp,
      qtyTanpaHpp: r.qtyTanpaHpp,
      profit,
      margin: totalSales > 0 ? Math.round((profit / totalSales) * 10000) / 100 : 0
    }
  })
  mapRows.sort((a, b) => b.profit - a.profit)

  const subtitleParts = []
  if (startDate) subtitleParts.push(new Date(startDate).toLocaleDateString('id-ID'))
  if (endDate) subtitleParts.push(new Date(endDate).toLocaleDateString('id-ID'))
  if (stores.length) subtitleParts.push(await storesLabel(stores))

  return {
    rows: mapRows,
    title: label,
    subtitle: subtitleParts.join(' - ') || 'Periode'
  }
}

const archetype = 'ranking'
const layout = {"valueKey":"profit"}

module.exports = { getData, defaultColumns, totals, filename, label, archetype, layout }
