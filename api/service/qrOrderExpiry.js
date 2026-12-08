const db = require('../../db/models')
const { recordAudit, ACTOR_TYPES } = require('../../utils/auditLog')

const { Op } = require('sequelize')

// BA gap 019 (DR-09): an unpaid pending QR order expires after a
// launch-configurable duration, so an abandoned order never keeps its
// table locked. The duration is the launch input QR_PENDING_EXPIRY_MINUTES
// (a positive whole number of minutes). Unset or invalid → expiry is off
// and nothing changes.
//
// Only an order nobody has acted on expires: a QR order (source 'qr',
// placed by a diner — createdBy NULL) that is still 'pending', has no
// money collected (no positive ledger row) and no split bill. It is
// cancelled with an 'expired' status note, its table is released when no
// other open order holds it, and the expiry is audited. A QR order takes
// no stock before payment, so there is nothing to give back.
// The status note that marks a system expiry (vs a staff cancellation).
// Matched in full (prefix + fixed wording), so a staff note that merely
// starts with "expired:" is never mistaken for the system's expiry.
const EXPIRY_NOTE_PREFIX = 'expired:'
const EXPIRY_NOTE_PATTERN = `${EXPIRY_NOTE_PREFIX} unpaid QR order after % minutes`

// Which of these cancelled orders ended by expiry rather than by staff —
// read from the expiry's status row, never from free text the diner sees.
const expiredOrderIds = async (orderIds) => {
  const ids = (orderIds || []).map(Number).filter(Number.isInteger)
  if (!ids.length) return new Set()
  const rows = await db.order_status.findAll({
    where: { order: ids, status: 'cancelled', notes: { [Op.like]: EXPIRY_NOTE_PATTERN } },
    attributes: ['order']
  })
  return new Set(rows.map((r) => Number(r.order)))
}

const qrPendingExpiryMinutes = () => {
  const minutes = Number(process.env.QR_PENDING_EXPIRY_MINUTES)
  return Number.isInteger(minutes) && minutes > 0 ? minutes : null
}

const OPEN_STATUSES = ['pending', 'confirmed', 'preparing', 'ready', 'served']

const expireOne = async (orderId, cutoff, minutes, actorType) =>
  db.sequelize.transaction(async (t) => {
    const order = await db.order.findByPk(orderId, { transaction: t, lock: t.LOCK.UPDATE })
    // Re-checked under the lock: a payment, a staff action or a concurrent
    // expiry since the candidate read wins.
    if (
      !order ||
      order.source !== 'qr' ||
      order.createdBy != null ||
      order.status !== 'pending' ||
      order.paymentStatus !== 'unpaid' ||
      new Date(order.createdAt) >= cutoff
    ) {
      return null
    }
    const collected = await db.transaction.count({
      where: { order: order.id, amount: { [Op.gt]: 0 } },
      transaction: t
    })
    // G-10 (MC-1): a retired split (cancelled/superseded/voided) keeps its
    // row now, so judge by status — only a live plan blocks expiry.
    const splits = await db.split_bill.count({
      where: { order: order.id, status: { [Op.in]: ['pending', 'paid'] } },
      transaction: t
    })
    if (collected > 0 || splits > 0) return null

    await order.update({ status: 'cancelled' }, { transaction: t })
    await db.order_status.create(
      {
        order: order.id,
        status: 'cancelled',
        createdBy: null,
        notes: `${EXPIRY_NOTE_PREFIX} unpaid QR order after ${minutes} minutes`
      },
      { transaction: t }
    )

    let tableReleased = false
    if (order.tableId) {
      const stillOpen = await db.order.count({
        where: {
          tableId: order.tableId,
          id: { [Op.ne]: order.id },
          status: OPEN_STATUSES
        },
        transaction: t
      })
      if (stillOpen === 0) {
        const [released] = await db.table.update(
          { status: 'available' },
          { where: { id: order.tableId, status: 'occupied' }, transaction: t }
        )
        tableReleased = released > 0
      }
    }

    await recordAudit({
      actor: { type: actorType, id: null, name: null },
      action: 'status_change',
      entity: 'order',
      entityId: order.id,
      storeId: order.store ?? null,
      description: `QR order ${order.orderNumber} expired unpaid after ${minutes} minutes`,
      reason: 'DR-09 unpaid pending QR order expiry',
      previousState: { status: 'pending', paymentStatus: 'unpaid' },
      newState: { status: 'cancelled', tableReleased },
      source: 'qr_order_expiry',
      transaction: t
    })
    return { id: order.id, tableId: order.tableId, tableReleased }
  })

// Expires every stale QR order in scope (optionally one store and/or one
// table). Each order commits on its own, so one failure never blocks the
// rest. `limit` bounds how many one call expires (oldest first) so a
// scheduler tick stays small; the next tick picks up the rest. Returns the
// expired orders.
const expireStaleQrOrders = async ({
  store = null,
  tableId = null,
  now = new Date(),
  actorType = ACTOR_TYPES.SYSTEM,
  limit = null
} = {}) => {
  const minutes = qrPendingExpiryMinutes()
  if (!minutes) return []
  const cutoff = new Date(now.getTime() - minutes * 60 * 1000)
  const candidates = await db.order.findAll({
    where: {
      source: 'qr',
      createdBy: null,
      status: 'pending',
      paymentStatus: 'unpaid',
      createdAt: { [Op.lt]: cutoff },
      ...(store != null ? { store } : {}),
      ...(tableId != null ? { tableId } : {})
    },
    attributes: ['id'],
    order: [['id', 'ASC']]
  })
  // The limit counts expired orders, not candidates: a candidate expireOne
  // refuses (money already collected, a split bill) must never use up the
  // batch, or it would block every order behind it on each tick.
  const max = Number.isInteger(limit) && limit > 0 ? limit : Infinity
  const expired = []
  for (const { id } of candidates) {
    if (expired.length >= max) break
    const result = await expireOne(id, cutoff, minutes, actorType)
    if (result) expired.push(result)
  }
  return expired
}

module.exports = {
  EXPIRY_NOTE_PREFIX,
  expiredOrderIds,
  qrPendingExpiryMinutes,
  expireStaleQrOrders
}
