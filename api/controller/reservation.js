const db = require('../../db/models')
const { Op } = require('sequelize')
const Reservation = db.reservation
const Table = db.table
const Location = db.location
const { createAudit } = require('../../utils/auditLog')
const { enrichAuditFields } = require('../../utils/auditFields')
const { scalarStoreScope, tenantStoreWhere } = require('../../utils/tenantScope')
const { reservationSpan, shiftDate, spansOverlap } = require('../../utils/reservationSpan')
const { withDeadlockRetry } = require('../../utils/deadlockRetry')

// Only these hold their table; a cancelled, finished or missed one does not.
const HOLDING = ['pending', 'confirmed']

const reservationError = (statusCode, message, code) =>
  Object.assign(new Error(message), { statusCode, code })

// Reservations that could overlap `slot`: 23:00-01:00 reaches into the next
// date, so the day before and after count too.
const findOverlapping = async (slot, where, transaction) => {
  const span = reservationSpan(slot)
  if (!span) return []
  const nearby = await Reservation.findAll({
    where: {
      ...where,
      reservationDate: {
        [Op.in]: [-1, 0, 1].map((days) => shiftDate(slot.reservationDate, days))
      }
    },
    transaction
  })
  return nearby.filter((row) => spansOverlap(span, reservationSpan(row)))
}

// Locks the table, so of two requests for the same table and time the second
// one waits and then sees the first.
const lockTable = async (id, store, transaction) => {
  const table = await Table.findOne({
    where: { id, store },
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  if (!table) throw reservationError(400, 'Table not found')
  return table
}

const assertTableFree = async (slot, { statuses = HOLDING, exceptId } = {}, transaction) => {
  const taken = await findOverlapping(
    slot,
    {
      tableId: slot.tableId,
      status: statuses,
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {})
    },
    transaction
  )
  if (taken.length > 0) {
    throw reservationError(
      409,
      'This table is already reserved at that time',
      'RESERVATION_TABLE_CONFLICT'
    )
  }
}

// What an update must be checked against. Moving a reservation (or bringing a
// cancelled one back) needs a free table; confirming needs one that nobody
// else was confirmed for. Other edits pass, so an old double booking can
// still be corrected.
const statusesToCheck = (before, after) => {
  if (!after.tableId || !HOLDING.includes(after.status)) return []
  const time = (value) => String(value || '').slice(0, 5)
  const moved =
    Number(after.tableId) !== Number(before.tableId) ||
    String(after.reservationDate).slice(0, 10) !== String(before.reservationDate).slice(0, 10) ||
    time(after.startTime) !== time(before.startTime) ||
    time(after.endTime) !== time(before.endTime)
  if (moved || !HOLDING.includes(before.status)) return HOLDING
  return after.status === 'confirmed' && before.status !== 'confirmed' ? ['confirmed'] : []
}

const sendError = (res, error) => {
  if (error.statusCode) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {})
    })
  }
  console.error('Error:', error)
  return res.status(500).json({ success: false, message: 'Internal Server Error' })
}

exports.getAll = async (req, res) => {
  const store = req.query.store ||
      (req.user?.roleType !== 'super_admin' ? req.user?.store : null)
  const { page = 1, size = 10, date, status, search } = req.query
  const limit = parseInt(size)
  const offset = (parseInt(page) - 1) * limit

  try {
    const where = {}
    // Wave 4: without ?store a store-bound owner sees its tenant's outlets
    // only (a global super admin still sees all).
    if (store) where.store = store
    else Object.assign(where, await tenantStoreWhere(req))
    if (date) where.reservationDate = date
    if (status && status !== 'all') where.status = status
    if (search) {
      where[Op.or] = [
        { customerName: { [Op.iLike]: `%${search}%` } },
        { customerPhone: { [Op.iLike]: `%${search}%` } }
      ]
    }

    const { count, rows } = await Reservation.findAndCountAll({
      where,
      limit,
      offset,
      order: [['updatedAt', 'DESC']]
    })
    await enrichAuditFields(db, rows)

    const statsWhere = store ? { store } : {}
    const stats = {}
    for (const status of [
      'pending',
      'confirmed',
      'cancelled',
      'completed',
      'no_show'
    ]) {
      stats[status] = await Reservation.count({
        where: { ...statsWhere, status }
      })
    }

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: rows.map((r) => r.dataValues),
      pagination: {
        total: count,
        totalPages: Math.ceil(count / limit),
        page: parseInt(page),
        limit: parseInt(limit)
      },
      stats: { total: count, ...stats }
    })
  } catch (error) {
    console.error('Error:', error)
    return res
      .status(500)
      .json({ success: false, message: 'Internal Server Error' })
  }
}

exports.getById = async (req, res) => {
  const { id } = req.params
  const store = req.query.store ||
      (req.user?.roleType !== 'super_admin' ? req.user?.store : null)

  try {
    // Wave 4: the caller's tenant scope always applies — a super_admin used
    // to read any tenant's reservation by id.
    const reservation = await Reservation.findOne({
      where: await tenantStoreWhere(req, { id, ...(store ? { store } : {}) })
    })
    if (!reservation) {
      return res
        .status(404)
        .json({ success: false, message: 'Reservation not found' })
    }

    const result = reservation.toJSON()
    if (result.store) {
      const loc = await Location.findByPk(result.store, {
        attributes: ['id', 'name']
      })
      if (loc) result.storeInfo = loc.toJSON()
    }
    if (result.tableId) {
      const tbl = await Table.findByPk(result.tableId, {
        attributes: ['id', 'name']
      })
      if (tbl) result.tableInfo = tbl.toJSON()
    }

    return res.status(200).json({ success: true, data: result })
  } catch (error) {
    console.error('Error:', error)
    return res
      .status(500)
      .json({ success: false, message: 'Internal Server Error' })
  }
}

exports.create = async (req, res) => {
  const store = req.body.store || req.user?.store
  const {
    customerName,
    customerPhone,
    customerEmail,
    guestCount,
    reservationDate,
    startTime,
    endTime,
    notes,
    tableId
  } = req.body

  try {
    if (!customerName || !reservationDate || !startTime) {
      return res.status(400).json({
        success: false,
        message: 'customerName, reservationDate, and startTime are required'
      })
    }

    const values = {
      store,
      tableId: tableId || null,
      customerName,
      customerPhone,
      customerEmail,
      guestCount: guestCount || 1,
      reservationDate,
      startTime,
      endTime: endTime || null,
      notes,
      status: 'pending',
      createdBy: req.user?.id
    }
    const reservation = await withDeadlockRetry(() =>
      db.sequelize.transaction(async (transaction) => {
        if (tableId) {
          await lockTable(tableId, store, transaction)
          await assertTableFree(values, {}, transaction)
        }
        return Reservation.create(values, { transaction })
      })
    )

    createAudit(
      req,
      'create',
      'reservation',
      reservation.id,
      `Created reservation for ${customerName}`
    )

    return res.status(201).json({
      success: true,
      message: 'Reservation created',
      data: reservation
    })
  } catch (error) {
    return sendError(res, error)
  }
}

exports.update = async (req, res) => {
  const { id } = req.params
  // IDOR fix: req.body.store was trusted directly as the authorization
  // boundary. validateStoreAccess reads req.query.store *or* body.store
  // (query wins) to decide whether to 403 — so an attacker who passes
  // their own store in the query string (satisfying the middleware) while
  // putting a victim store in the body could reach here with an
  // attacker-chosen `store` neither this middleware nor this variable's
  // old definition actually verified against req.user.store. Only
  // super_admin may explicitly target another store; everyone else is
  // pinned to req.user.store regardless of what the body claims.
  const store =
    req.user?.roleType === 'super_admin'
      ? req.body.store || req.user?.store
      : req.user?.store
  const {
    customerName,
    customerPhone,
    customerEmail,
    guestCount,
    reservationDate,
    startTime,
    endTime,
    notes,
    status,
    tableId
  } = req.body

  try {
    const found = await Reservation.findOne({
      where: scalarStoreScope(req, { id })
    })
    if (!found) {
      return res
        .status(404)
        .json({ success: false, message: 'Reservation not found' })
    }

    const reservation = await withDeadlockRetry(() =>
      db.sequelize.transaction(async (transaction) => {
        // Read again per attempt: a retry must compare with the saved values.
        const reservation = await Reservation.findByPk(found.id, { transaction })
        if (!reservation) throw reservationError(404, 'Reservation not found')
        const after = {
          reservationDate: reservationDate ?? reservation.reservationDate,
          startTime: startTime ?? reservation.startTime,
          endTime: endTime === undefined ? reservation.endTime : endTime || null,
          status: status ?? reservation.status,
          tableId: tableId === undefined ? reservation.tableId : tableId
        }
        const statuses = statusesToCheck(reservation, after)
        if (tableId || statuses.length > 0) {
          await lockTable(after.tableId, store ?? reservation.store, transaction)
        }
        if (statuses.length > 0) {
          await assertTableFree(after, { statuses, exceptId: reservation.id }, transaction)
        }

        await reservation.update(
          {
            ...after,
            customerName: customerName ?? reservation.customerName,
            customerPhone: customerPhone ?? reservation.customerPhone,
            customerEmail: customerEmail ?? reservation.customerEmail,
            guestCount: guestCount ?? reservation.guestCount,
            notes: notes ?? reservation.notes,
            modifiedBy: req.user?.id
          },
          { transaction }
        )

        if (after.tableId) {
          await Table.update(
            { status: after.status === 'confirmed' ? 'reserved' : 'available' },
            { where: { id: after.tableId }, transaction }
          )
        }
        return reservation
      })
    )

    createAudit(
      req,
      'update',
      'reservation',
      id,
      `Updated reservation for ${customerName || reservation.customerName}`
    )

    return res.status(200).json({
      success: true,
      message: 'Reservation updated',
      data: reservation
    })
  } catch (error) {
    return sendError(res, error)
  }
}

exports.remove = async (req, res) => {
  const { id } = req.params

  try {
    // Same IDOR fix as update() — never trust req.body.store.
    const reservation = await Reservation.findOne({
      where: scalarStoreScope(req, { id })
    })
    if (!reservation) {
      return res
        .status(404)
        .json({ success: false, message: 'Reservation not found' })
    }

    if (reservation.tableId) {
      await Table.update(
        { status: 'available' },
        { where: { id: reservation.tableId } }
      )
    }
    await reservation.destroy()
    createAudit(req, 'delete', 'reservation', id, `Deleted reservation #${id}`)

    return res
      .status(200)
      .json({ success: true, message: 'Reservation deleted' })
  } catch (error) {
    console.error('Error:', error)
    return res
      .status(500)
      .json({ success: false, message: 'Internal Server Error' })
  }
}

exports.getAvailableTables = async (req, res) => {
  const store = req.query.store ||
      (req.user?.roleType !== 'super_admin' ? req.user?.store : null)
  const { date, startTime, endTime } = req.query

  try {
    if (!date || !startTime) {
      return res
        .status(400)
        .json({ success: false, message: 'date and startTime are required' })
    }

    const allTables = await Table.findAll({
      // The other statuses say how the table is now, not at that time: a table
      // confirmed for tomorrow is marked `reserved` already.
      where: { store, status: { [Op.ne]: 'maintenance' } }
    })

    const slot = { reservationDate: date, startTime, endTime }
    if (!reservationSpan(slot)) {
      return res
        .status(400)
        .json({ success: false, message: 'date and startTime are required' })
    }

    const overlapping = await findOverlapping(slot, { store, status: HOLDING })
    const reservedTableIds = new Set(overlapping.map((row) => row.tableId))
    const available = allTables.filter((t) => !reservedTableIds.has(t.id))

    return res.status(200).json({ success: true, data: available })
  } catch (error) {
    console.error('Error:', error)
    return res
      .status(500)
      .json({ success: false, message: 'Internal Server Error' })
  }
}
