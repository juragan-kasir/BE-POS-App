'use strict'

const db = require('../../db/models')
const {
  DEFAULT_TIMEZONE,
  isValidTimezone,
  getStoreDayBounds,
  getStoreLocalDate,
  shiftDateString
} = require('../../utils/businessDate')

const select = (sql, replacements) =>
  db.sequelize.query(sql, { replacements, type: db.sequelize.QueryTypes.SELECT })

const paymentStatusFe = (s) => (s === 'partially_paid' ? 'partial' : s || 'unpaid')

const toServiceId = (value) => {
  if (value === null || value === undefined) return value
  const str = String(value)
  if (/^-?\d+$/.test(str) && Number.isSafeInteger(Number(str))) return Number(str)
  return value
}

const orderDto = (row) => {
  const total = Number(row.totalPrice || 0)
  const paid = Number(row.netPaid || 0)
  return {
    id: row.id,
    orderNo: row.orderNumber,
    customerName: row.customerName || '',
    customerPhone: row.customerPhone || '',
    total,
    paid,
    remaining: Math.max(0, total - paid),
    paymentStatus: paymentStatusFe(row.paymentStatus),
    processStatus: row.processStatus,
    readyAt: row.readyAt,
    dueAt: row.dueAt,
    receivedAt: row.receivedAt
  }
}

const LIST_LEDGER_SQL = (extraWhere) => `
  WITH ledger AS (
    SELECT o.id,
      o."orderNumber",
      o."customerName",
      o."customerPhone",
      o."totalPrice",
      o."paymentStatus",
      lo."processStatus",
      lo."readyAt",
      lo."dueAt",
      COALESCE(lo."receivedAt", o."createdAt") AS "receivedAt",
      o."createdAt" AS "orderCreated",
      COALESCE(SUM(t.amount) FILTER (WHERE t.amount > 0), 0)::bigint AS paid,
      COALESCE(-SUM(t.amount) FILTER (WHERE t.amount < 0), 0)::bigint AS refunded
    FROM "laundry_order" lo
    JOIN "order" o ON o.id = lo."orderId" AND o."deletedAt" IS NULL
    LEFT JOIN "transaction" t ON t."order" = o.id AND t."deletedAt" IS NULL
    WHERE o.store = :store AND lo."deletedAt" IS NULL AND ${extraWhere}
    GROUP BY o.id, o."orderNumber", o."customerName", o."customerPhone",
      o."totalPrice", o."paymentStatus", o."createdAt", lo.id, lo."processStatus",
      lo."readyAt", lo."dueAt", COALESCE(lo."receivedAt", o."createdAt")
  )
  SELECT *, ("paid" - "refunded") AS "netPaid" FROM ledger
`

const getLaundryReport = async ({ store, timezone }) => {
  const tz = isValidTimezone(timezone) ? timezone : DEFAULT_TIMEZONE
  const todayStr = getStoreLocalDate(tz)
  const todayBounds = getStoreDayBounds(todayStr, tz)
  const tomorrowStart = getStoreDayBounds(shiftDateString(todayStr, 1), tz).start
  const dayKeys = []
  for (let offset = 6; offset >= 0; offset -= 1) {
    dayKeys.push(shiftDateString(todayStr, -offset))
  }
  const weekStart = getStoreDayBounds(dayKeys[0], tz).start

  const dailyOrderRows = await select(
    `WITH day_orders AS (
       SELECT lo."orderId" AS order_id,
         to_char(COALESCE(lo."receivedAt", o."createdAt") AT TIME ZONE :tz, 'YYYY-MM-DD') AS date
       FROM "laundry_order" lo
       JOIN "order" o ON o.id = lo."orderId" AND o."deletedAt" IS NULL
       WHERE o.store = :store AND lo."deletedAt" IS NULL
         AND lo."processStatus" <> 'CANCELLED'
         AND COALESCE(lo."receivedAt", o."createdAt") >= :weekStart
         AND COALESCE(lo."receivedAt", o."createdAt") < :tomorrowStart
     ),
     kg AS (
       SELECT d.order_id,
         COALESCE(SUM(CASE WHEN oi."serviceSnapshot"->>'type' = 'kiloan'
           THEN COALESCE((oi."serviceSnapshot"->>'billQty')::numeric, oi.quantity, 0)
           ELSE 0 END), 0) AS kg
       FROM day_orders d
       JOIN "order_item" oi ON oi."order" = d.order_id AND oi."deletedAt" IS NULL
       GROUP BY d.order_id
     )
     SELECT d.date, COUNT(*)::int AS orders,
       COALESCE(SUM(COALESCE(kg.kg, 0)), 0)::float AS kg
     FROM day_orders d
     LEFT JOIN kg ON kg.order_id = d.order_id
     GROUP BY d.date`,
    { store, tz, weekStart, tomorrowStart }
  )

  const dailyMoneyRows = await select(
    `SELECT to_char(t."createdAt" AT TIME ZONE :tz, 'YYYY-MM-DD') AS date,
       COALESCE(SUM(t.amount), 0)::bigint AS omzet,
       COALESCE(-SUM(t.amount) FILTER (WHERE t.amount < 0), 0)::bigint AS refunds
     FROM "transaction" t
     JOIN "order" o ON o.id = t."order" AND o."deletedAt" IS NULL
     JOIN "laundry_order" lo ON lo."orderId" = o.id AND lo."deletedAt" IS NULL
     WHERE o.store = :store AND t."deletedAt" IS NULL
       AND t."createdAt" >= :weekStart AND t."createdAt" < :tomorrowStart
     GROUP BY 1`,
    { store, tz, weekStart, tomorrowStart }
  )

  const [selfRows, serviceRows, readyRows, unpaidRows] = await Promise.all([
    select(
      `SELECT COUNT(*)::int AS count,
         COALESCE(SUM(o."totalPrice"), 0)::bigint AS omzet
       FROM "laundry_order" lo
       JOIN "order" o ON o.id = lo."orderId" AND o."deletedAt" IS NULL
       WHERE o.store = :store AND lo."deletedAt" IS NULL
         AND lo."processStatus" = 'PICKED_UP'
         AND lo."pickedUpAt" IS NOT NULL
         AND COALESCE(lo."receivedAt", o."createdAt") >= :todayStart
         AND COALESCE(lo."receivedAt", o."createdAt") < :tomorrowStart
         AND ABS(EXTRACT(EPOCH FROM (lo."pickedUpAt" - COALESCE(lo."receivedAt", o."createdAt"))) * 1000) < 60000
         AND EXISTS (
           SELECT 1 FROM "order_item" oi
           WHERE oi."order" = o.id AND oi."deletedAt" IS NULL
             AND COALESCE(oi."serviceSnapshot"->>'channel', '') = 'self'
         )
         AND NOT EXISTS (
           SELECT 1 FROM "order_item" oi
           WHERE oi."order" = o.id AND oi."deletedAt" IS NULL
             AND COALESCE(oi."serviceSnapshot"->>'channel', '') <> 'self'
         )`,
      { store, todayStart: todayBounds.start, tomorrowStart }
    ),
    select(
      `WITH svc AS (
         SELECT COALESCE(NULLIF(oi."serviceSnapshot"->>'serviceId', ''), oi."product"::text) AS sid,
           COALESCE(NULLIF(oi."productName", ''), NULLIF(oi."serviceSnapshot"->>'name', ''), '-') AS name,
           COALESCE(oi."serviceSnapshot"->>'unit', '') AS unit,
           COALESCE((oi."serviceSnapshot"->>'billQty')::numeric, oi.quantity, 0) AS qty,
           COALESCE(oi."totalPrice", 0) AS omzet,
           o."createdAt" AS order_created,
           oi.id AS item_id
         FROM "laundry_order" lo
         JOIN "order" o ON o.id = lo."orderId" AND o."deletedAt" IS NULL
         JOIN "order_item" oi ON oi."order" = o.id AND oi."deletedAt" IS NULL
         WHERE o.store = :store AND lo."deletedAt" IS NULL
           AND lo."processStatus" <> 'CANCELLED'
       ),
       meta AS (
         SELECT DISTINCT ON (sid) sid, name, unit
         FROM svc ORDER BY sid, order_created DESC, item_id ASC
       ),
       agg AS (
         SELECT sid, SUM(qty)::float AS qty, SUM(omzet)::bigint AS omzet,
           MIN(item_id) AS item_id
         FROM svc GROUP BY sid
       )
       SELECT a.sid, m.name, m.unit, a.qty, a.omzet
       FROM agg a JOIN meta m ON m.sid = a.sid
       ORDER BY a.omzet DESC, a.item_id ASC`,
      { store }
    ),
    select(
      `${LIST_LEDGER_SQL(`lo."processStatus" = 'READY'`)}
       ORDER BY "orderCreated" DESC, id DESC`,
      { store }
    ),
    select(
      `${LIST_LEDGER_SQL(`lo."processStatus" <> 'CANCELLED'`)}
       WHERE ("totalPrice" - ("paid" - "refunded")) > 0
       ORDER BY "orderCreated" DESC, id DESC`,
      { store }
    )
  ])

  const orderByDate = new Map(dailyOrderRows.map((r) => [r.date, r]))
  const moneyByDate = new Map(dailyMoneyRows.map((r) => [r.date, r]))
  const daily = dayKeys.map((date) => {
    const ord = orderByDate.get(date)
    const money = moneyByDate.get(date)
    return {
      date,
      orders: Number(ord?.orders || 0),
      kg: Number(Number(ord?.kg || 0).toFixed(2)),
      omzet: Number(money?.omzet || 0),
      refunds: Number(money?.refunds || 0)
    }
  })
  const today = daily[daily.length - 1]

  const perService = serviceRows.map((r) => ({
    serviceId: toServiceId(r.sid),
    name: r.name,
    unit: r.unit || '',
    qty: Number(r.qty || 0),
    omzet: Number(r.omzet || 0)
  }))

  const readyOrders = readyRows.map(orderDto).sort(
    (a, b) => new Date(a.readyAt || a.dueAt || 0) - new Date(b.readyAt || b.dueAt || 0)
  )
  const unpaidOrders = unpaidRows.map(orderDto).sort(
    (a, b) => new Date(a.dueAt || 0) - new Date(b.dueAt || 0)
  )
  const unpaidAmount = unpaidRows.reduce(
    (sum, row) => sum + Math.max(0, Number(row.totalPrice || 0) - Number(row.netPaid || 0)),
    0
  )

  return {
    summary: {
      todayOrders: today.orders,
      todayKg: today.kg,
      todayPayments: today.omzet,
      todayRefunds: today.refunds,
      todaySelf: Number(selfRows[0]?.count || 0),
      todaySelfOmzet: Number(selfRows[0]?.omzet || 0),
      unpaidCount: unpaidOrders.length,
      unpaidAmount,
      readyCount: readyOrders.length
    },
    daily,
    perService,
    notPickedUp: readyOrders,
    unpaid: unpaidOrders
  }
}

module.exports = { getLaundryReport }
