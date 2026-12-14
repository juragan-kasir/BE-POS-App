'use strict'

const db = require('../../db/models')
const { mergeMethodRows } = require('./canonicalPayment')
const { unsettledSaleSql } = require('../../utils/completedSaleSql')
const {
  DEFAULT_TIMEZONE,
  isValidTimezone,
  getStoreLocalDate,
  getStoreDayBounds,
  daysBetweenDateStrings,
  shiftDateString
} = require('../../utils/businessDate')

// Owner/admin dashboard figures of one laundry or bakery outlet over a date
// range. Both verticals keep their money on the POS order + transaction and
// their workflow on a side table, so one query set serves both.
//
// - `received` is money in the ledger on that day (refund rows are negative),
//   the same definition as GET /laundry/report `daily[].omzet`.
// - `orders` / `orderValue` / `topItems` count orders taken in the range and
//   not cancelled, paid or not.
// - `outstanding` is the current open balance, whatever the range.
// Days are the outlet's calendar days.

const MAX_RANGE_DAYS = 92
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

const VERTICALS = Object.freeze({
  laundry: { table: 'laundry_order', takenAt: 'v."receivedAt"', qty: `COALESCE((it."serviceSnapshot"->>'billQty')::numeric, it."quantity")` },
  bakery: { table: 'bakery_order', takenAt: 'o."createdAt"', qty: 'it."quantity"' }
})

const invalid = (message) => {
  const err = new Error(message)
  err.statusCode = 400
  err.code = 'VALIDATION_FAILED'
  return err
}

const isRealDate = (value) => DATE_ONLY.test(value) && shiftDateString(value, 0) === value

/** Inclusive outlet-local range; both bounds omitted = the last 7 days. */
const resolveRange = ({ from, to } = {}, timezone) => {
  const end = String(to || getStoreLocalDate(timezone))
  if (!isRealDate(end)) throw invalid('Tanggal harus berformat YYYY-MM-DD')
  const range = { from: String(from || shiftDateString(end, -6)), to: end }
  if (!isRealDate(range.from)) throw invalid('Tanggal harus berformat YYYY-MM-DD')
  const days = daysBetweenDateStrings(range.to, range.from) + 1
  if (days < 1) throw invalid('Tanggal akhir harus setelah tanggal awal')
  if (days > MAX_RANGE_DAYS) throw invalid(`Rentang tanggal maksimal ${MAX_RANGE_DAYS} hari`)
  return { ...range, days }
}

const select = (sql, replacements) =>
  db.sequelize.query(sql, { replacements, type: db.sequelize.QueryTypes.SELECT })

const boundsOf = (from, to, timezone) => ({
  start: getStoreDayBounds(from, timezone).start,
  end: getStoreDayBounds(shiftDateString(to, 1), timezone).start
})

const verticalDashboard = async ({ vertical, store, timezone, from, to }) => {
  const { table, takenAt, qty } = VERTICALS[vertical]
  const tz = isValidTimezone(timezone) ? timezone : DEFAULT_TIMEZONE
  const range = resolveRange({ from, to }, tz)
  const previous = { from: shiftDateString(range.from, -range.days), to: shiftDateString(range.from, -1) }

  const current = { store, tz, ...boundsOf(range.from, range.to, tz) }
  const before = { store, tz, ...boundsOf(previous.from, previous.to, tz) }

  const scope = `FROM "${table}" v JOIN "order" o ON o.id = v."orderId" AND o."deletedAt" IS NULL`
  const ledger = `${scope} JOIN "transaction" t ON t."order" = o.id AND t."deletedAt" IS NULL
    WHERE v.store = :store AND t."createdAt" >= :start AND t."createdAt" < :end`
  const taken = `v.store = :store AND ${takenAt} >= :start AND ${takenAt} < :end`
  const notCancelled = `v."processStatus" <> 'CANCELLED'`

  const receivedSql = `SELECT COALESCE(SUM(t.amount), 0)::bigint AS received,
      COALESCE(-SUM(t.amount) FILTER (WHERE t.amount < 0), 0)::bigint AS refunds ${ledger}`
  const ordersSql = `SELECT COUNT(*)::int AS orders, COALESCE(SUM(o."totalPrice"), 0)::bigint AS value
    ${scope} WHERE ${taken} AND ${notCancelled}`

  const [money, orders, prevMoney, prevOrders, moneyByDay, ordersByDay, methods, statuses, items, open] = await Promise.all([
    select(receivedSql, current),
    select(ordersSql, current),
    select(receivedSql, before),
    select(ordersSql, before),
    select(
      `SELECT to_char(t."createdAt" AT TIME ZONE :tz, 'YYYY-MM-DD') AS date, SUM(t.amount)::bigint AS received ${ledger} GROUP BY 1`,
      current
    ),
    select(
      `SELECT to_char(${takenAt} AT TIME ZONE :tz, 'YYYY-MM-DD') AS date, COUNT(*)::int AS orders
        ${scope} WHERE ${taken} AND ${notCancelled} GROUP BY 1`,
      current
    ),
    select(
      `SELECT t."typePayment" AS method, t."paymentMethodName" AS name,
          COUNT(DISTINCT o.id) FILTER (WHERE t.amount > 0)::int AS count, SUM(t.amount)::bigint AS amount
        ${ledger} GROUP BY 1, 2`,
      current
    ),
    select(`SELECT v."processStatus"::text AS status, COUNT(*)::int AS count ${scope} WHERE ${taken} GROUP BY 1 ORDER BY 2 DESC, 1`, current),
    select(
      `SELECT it."product" AS id, MAX(it."productName") AS name, SUM(${qty})::float AS qty, COALESCE(SUM(it."totalPrice"), 0)::bigint AS amount
        ${scope} JOIN "order_item" it ON it."order" = o.id
        WHERE ${taken} AND ${notCancelled} GROUP BY it."product" ORDER BY amount DESC, qty DESC LIMIT 5`,
      current
    ),
    select(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(GREATEST(x.total - x.paid, 0)), 0)::bigint AS amount FROM (
          SELECT o."totalPrice" AS total,
            COALESCE((SELECT SUM(t.amount) FROM "transaction" t WHERE t."order" = o.id AND t."deletedAt" IS NULL), 0) AS paid
          ${scope} WHERE v.store = :store AND ${notCancelled} AND (o."paymentStatus" IS NULL OR ${unsettledSaleSql('o.')})
        ) x WHERE x.total > x.paid`,
      { store }
    )
  ])

  const receivedOn = new Map(moneyByDay.map((r) => [r.date, Number(r.received)]))
  const ordersOn = new Map(ordersByDay.map((r) => [r.date, r.orders]))
  const daily = Array.from({ length: range.days }, (_, i) => {
    const date = shiftDateString(range.from, i)
    return { date, received: receivedOn.get(date) || 0, orders: ordersOn.get(date) || 0 }
  })
  const orderValue = Number(orders[0].value)

  return {
    range: { from: range.from, to: range.to, timezone: tz },
    summary: {
      received: Number(money[0].received),
      refunds: Number(money[0].refunds),
      orders: orders[0].orders,
      orderValue,
      avgOrder: orders[0].orders ? Math.round(orderValue / orders[0].orders) : 0
    },
    previous: { ...previous, received: Number(prevMoney[0].received), orders: prevOrders[0].orders },
    outstanding: { count: open[0].count, amount: Number(open[0].amount) },
    daily,
    byMethod: mergeMethodRows(methods),
    byStatus: statuses,
    topItems: items.map((r) => ({ id: r.id == null ? null : String(r.id), name: r.name || '-', qty: r.qty || 0, amount: Number(r.amount) }))
  }
}

module.exports = { verticalDashboard, resolveRange, MAX_RANGE_DAYS }
