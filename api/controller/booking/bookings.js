'use strict'

const { Op } = require('sequelize')
const db = require('../../../db/models')
const { bookingRoute, withStatus } = require('./http')
const { BookingError, publicStore, settingsOf } = require('../../service/bookingContext')
const {
  BookingInput,
  BookingPatch,
  RescheduleInput,
  TransitionInput,
  PaymentInput,
  DateRange
} = require('../../validation/bookingSchemas')
const { BLOCKING_STATUSES, priceOf, assertRange, slotOf, isOpen, assertTransition } = require('../../service/bookingRules')
const { zonedToUtc, addDays, toIso } = require('../../service/salonTime')
const { nextDailySequence } = require('../../../utils/documentNumber')
const {
  idParam,
  notFound,
  toE164,
  localPhone,
  pgCode,
  pgConstraint,
  stableHash,
  idempotencyKeyOf,
  assertSameRequest,
  addHistory
} = require('./shared')

// Bookings, their payments and the report (BOOKING-BA §4.3–4.8). The rules
// are pure (service/bookingRules.js); this file loads, locks and writes.
//
// Lock order everywhere: booking row → resource rows by id. Locking the
// resources makes writers for the same resource queue up; without it two
// inserts can deadlock on the exclusion constraint instead of one losing.

const HOUR = 3600000
const MAX_RANGE_DAYS = 366
const EXCLUSION_VIOLATION = '23P01'
const UNIQUE_VIOLATION = '23505'
const EDITABLE = ['draft', 'pending_payment', 'confirmed', 'in_progress']
const MOVABLE = ['draft', 'pending_payment', 'confirmed']

const withLines = [
  { model: db.booking_item, as: 'items', separate: true, order: [['id', 'ASC']] },
  { model: db.booking_resource_slot, as: 'slots', separate: true, order: [['id', 'ASC']] }
]

// ---------- serialization ----------

const publicBooking = (b) => ({
  id: String(b.id),
  code: b.code,
  storeId: String(b.store),
  source: b.source,
  status: b.status,
  customerId: b.memberId == null ? null : String(b.memberId),
  customerName: b.customerName,
  customerPhone: b.customerPhone,
  customerAddress: b.customerAddress,
  startAt: toIso(b.startAt),
  endAt: toIso(b.endAt),
  holdUntil: b.status === 'pending_payment' && b.holdUntil ? toIso(b.holdUntil) : null,
  notes: b.notes,
  resourceIds: (b.slots || []).map((s) => String(s.resourceId)),
  items: (b.items || []).map((i) => ({
    packageId: i.packageId == null ? null : String(i.packageId),
    name: i.name,
    qty: i.qty,
    unitPrice: i.unitPrice,
    totalPrice: i.totalPrice
  })),
  subtotal: b.subtotal,
  discount: b.discount,
  total: b.total,
  depositAmount: b.depositAmount,
  paidAmount: b.paidAmount,
  balanceAmount: b.total - b.paidAmount,
  cancelReason: b.cancelReason,
  cancelActor: b.cancelActor,
  createdAt: toIso(b.createdAt)
})

const publicPayment = (p) => ({
  id: String(p.id),
  bookingId: String(p.bookingId),
  kind: p.kind,
  method: p.method,
  amount: p.amount,
  status: p.status,
  reference: p.reference,
  note: p.note,
  paidAt: p.paidAt ? toIso(p.paidAt) : null,
  createdAt: toIso(p.createdAt)
})

// ---------- loading ----------

const loadBooking = async (id, transaction) => publicBooking(await db.booking.findByPk(id, { include: withLines, transaction }))

const scopeOf = (booking, store) => ({ tenantId: booking.tenant.id, store: store.id })

const lockBooking = async (booking, store, rawId, transaction) => {
  const row = await db.booking.findOne({
    where: { id: idParam(rawId, 'Booking tidak ditemukan'), ...scopeOf(booking, store) },
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  if (!row) throw notFound('Booking tidak ditemukan')
  return row
}

/** Crew / MUA see only bookings of the resources linked to their login. */
const ownBookingsOnly = (booking) =>
  booking.canonicalRole === 'staff'
    ? {
        id: {
          [Op.in]: db.sequelize.literal(
            `(SELECT s."bookingId" FROM "booking_resource_slot" s JOIN "booking_resource" r ON r.id = s."resourceId" WHERE r."userId" = ${Number(booking.user.id)})`
          )
        }
      }
    : {}

const rangeOf = (store, query) => {
  const { from, to } = DateRange.parse({ from: query.from, to: query.to })
  if ((Date.parse(to) - Date.parse(from)) / (24 * HOUR) > MAX_RANGE_DAYS) {
    throw new BookingError('VALIDATION_FAILED', 'Rentang tanggal maksimal 1 tahun', 400, { field: 'to' })
  }
  const { timezone } = publicStore(store)
  return { start: new Date(zonedToUtc(from, '00:00', timezone)), end: new Date(zonedToUtc(addDays(to, 1), '00:00', timezone)) }
}

/**
 * BR-BKG-013: an unpaid hold past holdUntil expires and frees its slots. Runs
 * before anything that reads the schedule or needs a slot, so no job is
 * needed. A booking that already received money is never dropped by a timer.
 * One statement: a payment holding the row lock makes the UPDATE re-check.
 */
const expireHolds = (tenantId) =>
  db.sequelize.query(
    `WITH gone AS (
       UPDATE "booking" SET status = 'expired', "updatedAt" = NOW()
        WHERE "tenantId" = :tenantId AND status = 'pending_payment' AND "holdUntil" < NOW()
          AND "paidAmount" = 0 AND "deletedAt" IS NULL
        RETURNING id, "tenantId"
     ), freed AS (
       UPDATE "booking_resource_slot" s SET blocking = false, "updatedAt" = NOW()
         FROM gone WHERE s."bookingId" = gone.id
     )
     INSERT INTO "booking_status_history" ("tenantId", "bookingId", event, "fromStatus", "toStatus")
     SELECT "tenantId", id, 'transition', 'pending_payment', 'expired' FROM gone`,
    { replacements: { tenantId } }
  )

// ---------- writing ----------

const uniqueIds = (ids, message) => [...new Set(ids.map((id) => idParam(id, message)))].sort((a, b) => a - b)

/** Locked, bookable resources for [start, end) (BR-BKG-005/-006). */
const claimResources = async (booking, store, rawIds, start, end, transaction, alreadyBooked = []) => {
  const ids = uniqueIds(rawIds, 'Resource tidak ditemukan')
  if (!ids.length) return []
  const rows = await db.booking_resource.findAll({
    where: { id: ids, ...scopeOf(booking, store) },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  if (rows.length !== ids.length) throw notFound('Resource tidak ditemukan')
  const windows = await db.booking_resource_availability.findAll({ where: { resourceId: ids }, transaction })
  const { timezone } = publicStore(store)
  for (const r of rows) {
    // A resource switched off later stays on the bookings that have it.
    if (!r.active && !alreadyBooked.includes(r.id)) {
      throw new BookingError('RESOURCE_INACTIVE', `${r.name} sedang nonaktif`, 409, { resourceId: String(r.id) })
    }
    if (!isOpen(windows.filter((w) => w.resourceId === r.id), start, end, timezone)) {
      throw new BookingError('OUTSIDE_AVAILABILITY', `${r.name} tidak tersedia di jam itu`, 409, { resourceId: String(r.id) })
    }
  }
  return rows
}

const writeSlots = async (row, resources, transaction) => {
  await db.booking_resource_slot.destroy({ where: { bookingId: row.id }, transaction })
  await db.booking_resource_slot.bulkCreate(
    resources.map((r) => ({
      tenantId: row.tenantId,
      bookingId: row.id,
      resourceId: r.id,
      ...slotOf(r, row.startAt.getTime(), row.endAt.getTime()),
      blocking: BLOCKING_STATUSES.includes(row.status)
    })),
    { transaction }
  )
}

const slotIds = async (row, transaction) =>
  (await db.booking_resource_slot.findAll({ where: { bookingId: row.id }, attributes: ['resourceId'], transaction })).map((s) => s.resourceId)

const checkPackages = async (booking, items, transaction) => {
  const ids = uniqueIds(items.map((i) => i.packageId).filter((id) => id != null), 'Paket tidak ditemukan')
  if (!ids.length) return
  const n = await db.booking_package.count({ where: { id: ids, tenantId: booking.tenant.id }, transaction })
  if (n !== ids.length) throw notFound('Paket tidak ditemukan')
}

const writeItems = async (row, lines, transaction) => {
  await db.booking_item.destroy({ where: { bookingId: row.id }, transaction })
  await db.booking_item.bulkCreate(
    lines.map((i) => ({
      tenantId: row.tenantId,
      bookingId: row.id,
      packageId: i.packageId == null ? null : Number(i.packageId),
      name: i.name,
      qty: i.qty,
      unitPrice: i.unitPrice,
      totalPrice: i.totalPrice
    })),
    { transaction }
  )
}

/** The customer card of a booking: the given one, else the one with this phone. */
const memberFor = async (booking, customerId, phone, transaction) => {
  const where = { tenantId: booking.tenant.id }
  if (customerId != null) {
    const member = await db.member.findOne({
      where: { ...where, id: idParam(customerId, 'Pelanggan tidak ditemukan') },
      attributes: ['id'],
      transaction
    })
    if (!member) throw notFound('Pelanggan tidak ditemukan')
    return member.id
  }
  const known = await db.member.findOne({ where: { ...where, phoneNumber: phone }, attributes: ['id'], transaction })
  return known ? known.id : null
}

const holdUntilFor = (booking) => new Date(Date.now() + settingsOf(booking.tenant).holdHours * HOUR)

/** BR-BKG-017: how late a booking may still move; the owner may override. */
const assertMovable = (booking, row) => {
  if (!MOVABLE.includes(row.status)) {
    throw new BookingError('RESCHEDULE_NOT_ALLOWED', 'Jadwal booking ini sudah tidak bisa diubah', 409, { status: row.status })
  }
  if (row.status === 'draft' || booking.canonicalRole === 'owner') return
  const { cancelCutoffHours } = settingsOf(booking.tenant)
  if (row.startAt.getTime() - Date.now() < cancelCutoffHours * HOUR) {
    throw new BookingError(
      'RESCHEDULE_NOT_ALLOWED',
      `Jadwal hanya bisa diubah paling lambat ${cancelCutoffHours} jam sebelum mulai. Minta owner untuk mengubahnya.`,
      409,
      { cancelCutoffHours }
    )
  }
}

/** Move a locked booking to other times and/or resources. */
const moveBooking = async (booking, store, row, { startAt, endAt, resourceIds }, user, transaction) => {
  assertMovable(booking, row)
  const start = Date.parse(startAt)
  const end = Date.parse(endAt)
  assertRange(start, end)
  const before = await slotIds(row, transaction)
  const resources = await claimResources(booking, store, resourceIds ?? before, start, end, transaction, before)
  const meta = {
    from: { startAt: toIso(row.startAt), endAt: toIso(row.endAt), resourceIds: before.map(String) },
    to: { startAt: toIso(start), endAt: toIso(end), resourceIds: resources.map((r) => String(r.id)) }
  }
  await row.update({ startAt: new Date(start), endAt: new Date(end), modifiedBy: user.id }, { transaction })
  await writeSlots(row, resources, transaction)
  await addHistory(row, { event: 'reschedule', fromStatus: row.status, meta }, user, transaction)
}

/** Change the status of a locked booking; its slots follow. */
const changeStatus = async (booking, store, row, to, { reason = null, actor = null } = {}, user, transaction) => {
  assertTransition(row, to)
  const from = row.status
  if (from === 'draft' && BLOCKING_STATUSES.includes(to)) {
    // A draft held nothing: its resources may have closed since.
    await claimResources(booking, store, await slotIds(row, transaction), row.startAt.getTime(), row.endAt.getTime(), transaction)
  }
  await row.update(
    {
      status: to,
      holdUntil: to === 'pending_payment' ? holdUntilFor(booking) : null,
      ...(to === 'cancelled' ? { cancelReason: reason, cancelActor: actor } : {}),
      ...(to === 'no_show' ? { cancelReason: reason } : {}),
      modifiedBy: user.id
    },
    { transaction }
  )
  await db.booking_resource_slot.update(
    { blocking: BLOCKING_STATUSES.includes(to) },
    { where: { bookingId: row.id }, transaction }
  )
  await addHistory(row, { event: 'transition', fromStatus: from, reason, meta: actor ? { actor } : null }, user, transaction)
}

/**
 * Run a write that may lose a slot to another booking. The constraint has the
 * last word; the winner's code is looked up for the message.
 */
const guardSlots = async (work, wanted) => {
  try {
    return await work()
  } catch (err) {
    if (pgCode(err) !== EXCLUSION_VIOLATION) throw err
    const { resourceIds, startAt, endAt, exceptId } = await wanted()
    const resources = await db.booking_resource.findAll({ where: { id: resourceIds.map(Number) } })
    let winner = null
    for (const r of resources) {
      const { slotStart, slotEnd } = slotOf(r, Date.parse(startAt), Date.parse(endAt))
      const slot = await db.booking_resource_slot.findOne({
        where: {
          resourceId: r.id,
          blocking: true,
          slotStart: { [Op.lt]: slotEnd },
          slotEnd: { [Op.gt]: slotStart },
          ...(exceptId ? { bookingId: { [Op.ne]: exceptId } } : {})
        }
      })
      if (slot) {
        winner = { resource: r, booking: await db.booking.findByPk(slot.bookingId, { attributes: ['code'] }) }
        break
      }
    }
    throw new BookingError(
      'SLOT_TAKEN',
      winner?.booking
        ? `${winner.resource.name} sudah dipakai booking ${winner.booking.code} di jam itu`
        : 'Resource sudah dipakai booking lain di jam itu',
      409,
      winner?.booking ? { conflictWith: winner.booking.code, resourceId: String(winner.resource.id) } : undefined
    )
  }
}

// ---------- list / detail ----------

exports.listBookings = bookingRoute({ perm: 'booking.read', store: true }, async ({ booking, store, query }) => {
  const { start, end } = rangeOf(store, query)
  await expireHolds(booking.tenant.id)
  const rows = await db.booking.findAll({
    // Overlap, not start: a rental that began yesterday is still out today.
    where: { ...scopeOf(booking, store), startAt: { [Op.lt]: end }, endAt: { [Op.gt]: start }, ...ownBookingsOnly(booking) },
    include: withLines,
    order: [['startAt', 'ASC'], ['id', 'ASC']]
  })
  return { data: rows.map(publicBooking) }
})

const readBooking = async (booking, store, rawId) => {
  await expireHolds(booking.tenant.id)
  const row = await db.booking.findOne({
    where: {
      [Op.and]: [{ id: idParam(rawId, 'Booking tidak ditemukan') }, scopeOf(booking, store), ownBookingsOnly(booking)]
    },
    include: withLines
  })
  if (!row) throw notFound('Booking tidak ditemukan')
  return row
}

exports.getBooking = bookingRoute({ perm: 'booking.read', store: true }, async ({ booking, store, params }) =>
  publicBooking(await readBooking(booking, store, params.id))
)

// ---------- create ----------

const replayBooking = async (tenantId, idempotencyKey, requestHash) => {
  const prior = await db.booking.findOne({ where: { tenantId, idempotencyKey }, attributes: ['id', 'requestHash'], paranoid: false })
  if (!prior) return null
  assertSameRequest(prior, requestHash)
  const row = await db.booking.findByPk(prior.id, { include: withLines, paranoid: false })
  return withStatus(200, publicBooking(row), { 'Idempotent-Replay': 'true' })
}

exports.createBooking = bookingRoute({ perm: 'booking.manage', store: true }, async ({ req, booking, store, user, body }) => {
  const input = BookingInput.parse(body)
  const tenantId = booking.tenant.id
  const idempotencyKey = idempotencyKeyOf(req)
  const requestHash = idempotencyKey ? stableHash({ ...input, store: store.id }) : null
  if (idempotencyKey) {
    const replay = await replayBooking(tenantId, idempotencyKey, requestHash)
    if (replay) return replay
  }
  const phone = toE164(input.customerPhone, 'customerPhone')
  const start = Date.parse(input.startAt)
  const end = Date.parse(input.endAt)
  assertRange(start, end)
  const { lines, ...amounts } = priceOf(input.items, input.discount, input.depositAmount)
  // A new booking starts as a draft with nothing paid.
  if (input.status !== 'draft') assertTransition({ status: 'draft', paidAmount: 0, ...amounts }, input.status)
  await expireHolds(tenantId)

  const work = () =>
    db.sequelize.transaction(async (t) => {
      const resources = await claimResources(booking, store, input.resourceIds, start, end, t)
      await checkPackages(booking, lines, t)
      const { counterDate, seq } = await nextDailySequence('booking', store.id, { transaction: t })
      const row = await db.booking.create(
        {
          tenantId,
          store: store.id,
          code: `BKG-${counterDate.slice(2).replace(/-/g, '')}-${String(seq).padStart(3, '0')}`,
          source: 'admin',
          status: input.status,
          memberId: await memberFor(booking, input.customerId, phone, t),
          customerName: input.customerName,
          customerPhone: localPhone(phone),
          customerAddress: input.customerAddress,
          startAt: new Date(start),
          endAt: new Date(end),
          holdUntil: input.status === 'pending_payment' ? holdUntilFor(booking) : null,
          notes: input.notes,
          ...amounts,
          idempotencyKey,
          requestHash,
          createdBy: user.id
        },
        { transaction: t }
      )
      await writeItems(row, lines, t)
      await writeSlots(row, resources, t)
      await addHistory(row, { event: 'created' }, user, t)
      return loadBooking(row.id, t)
    })
  try {
    return withStatus(201, await guardSlots(work, async () => input))
  } catch (err) {
    // A retry that raced its own first attempt lost either the key or the slot.
    const lostRace = err.code === 'SLOT_TAKEN' || (pgCode(err) === UNIQUE_VIOLATION && /idempotency/.test(pgConstraint(err)))
    const replay = idempotencyKey && lostRace ? await replayBooking(tenantId, idempotencyKey, requestHash) : null
    if (replay) return replay
    throw err
  }
})

// ---------- update / delete ----------

exports.updateBooking = bookingRoute({ perm: 'booking.manage', store: true }, async ({ booking, store, user, body, params }) => {
  const input = BookingPatch.parse(body)
  const given = (key) => body[key] !== undefined
  await expireHolds(booking.tenant.id)
  let current
  const work = () =>
    db.sequelize.transaction(async (t) => {
      const row = await lockBooking(booking, store, params.id, t)
      if (!EDITABLE.includes(row.status)) {
        throw new BookingError('INVALID_TRANSITION', 'Booking ini sudah selesai atau batal, tidak bisa diubah', 409, { from: row.status })
      }
      const before = await slotIds(row, t)
      current = { exceptId: row.id, startAt: toIso(row.startAt), endAt: toIso(row.endAt), resourceIds: before }

      const patch = { modifiedBy: user.id }
      if (given('customerName')) patch.customerName = input.customerName
      if (given('customerAddress')) patch.customerAddress = input.customerAddress
      if (given('notes')) patch.notes = input.notes
      if (given('customerPhone') || given('customerId')) {
        const phone = toE164(input.customerPhone ?? row.customerPhone, 'customerPhone')
        patch.customerPhone = localPhone(phone)
        patch.memberId = await memberFor(booking, input.customerId, phone, t)
      }
      if (given('items') || given('discount') || given('depositAmount')) {
        const items = input.items ?? (await db.booking_item.findAll({ where: { bookingId: row.id }, order: [['id', 'ASC']], transaction: t }))
        const { lines, ...amounts } = priceOf(
          items.map((i) => ({ packageId: i.packageId, name: i.name, qty: i.qty, unitPrice: i.unitPrice })),
          input.discount ?? row.discount,
          input.depositAmount ?? row.depositAmount
        )
        if (amounts.total < row.paidAmount) {
          throw new BookingError('OVERPAYMENT', 'Total baru lebih kecil dari yang sudah dibayar', 409, { paidAmount: row.paidAmount })
        }
        if (given('items')) {
          await checkPackages(booking, lines, t)
          await writeItems(row, lines, t)
        }
        Object.assign(patch, amounts)
      }
      await row.update(patch, { transaction: t })
      await addHistory(row, { event: 'edit', fromStatus: row.status, meta: { fields: Object.keys(body) } }, user, t)

      // The edit form sends the whole booking: only a real change is a move.
      const next = {
        startAt: input.startAt ?? current.startAt,
        endAt: input.endAt ?? current.endAt,
        resourceIds: input.resourceIds ?? before
      }
      const sameSet = [...new Set(next.resourceIds.map(Number))].sort().join() === [...before].sort().join()
      if (Date.parse(next.startAt) !== row.startAt.getTime() || Date.parse(next.endAt) !== row.endAt.getTime() || !sameSet) {
        current = { ...next, exceptId: row.id }
        await moveBooking(booking, store, row, next, user, t)
      }
      if (input.status && input.status !== row.status) await changeStatus(booking, store, row, input.status, {}, user, t)
      return loadBooking(row.id, t)
    })
  return guardSlots(work, async () => current)
})

exports.deleteBooking = bookingRoute({ perm: 'booking.manage', store: true }, async ({ booking, store, user, params }) =>
  db.sequelize.transaction(async (t) => {
    const row = await lockBooking(booking, store, params.id, t)
    // BR-BKG-020
    if (row.status !== 'draft' || row.paidAmount > 0) {
      throw new BookingError('INVALID_TRANSITION', 'Hanya draft tanpa pembayaran yang bisa dihapus. Batalkan booking ini.', 409, { from: row.status })
    }
    await addHistory(row, { event: 'delete', fromStatus: row.status }, user, t)
    await row.destroy({ transaction: t })
    return { ok: true }
  })
)

// ---------- status / reschedule ----------

exports.transitionBooking = bookingRoute({ perm: 'booking.manage', store: true }, async ({ booking, store, user, body, params }) => {
  const input = TransitionInput.parse(body)
  await expireHolds(booking.tenant.id)
  let current
  const work = () =>
    db.sequelize.transaction(async (t) => {
      const row = await lockBooking(booking, store, params.id, t)
      current = { exceptId: row.id, startAt: toIso(row.startAt), endAt: toIso(row.endAt), resourceIds: await slotIds(row, t) }
      await changeStatus(booking, store, row, input.status, input, user, t)
      return loadBooking(row.id, t)
    })
  return guardSlots(work, async () => current)
})

exports.rescheduleBooking = bookingRoute({ perm: 'booking.manage', store: true }, async ({ booking, store, user, body, params }) => {
  const input = RescheduleInput.parse(body)
  await expireHolds(booking.tenant.id)
  let current
  const work = () =>
    db.sequelize.transaction(async (t) => {
      const row = await lockBooking(booking, store, params.id, t)
      current = { exceptId: row.id, ...input, resourceIds: input.resourceIds ?? (await slotIds(row, t)) }
      await moveBooking(booking, store, row, input, user, t)
      return loadBooking(row.id, t)
    })
  return guardSlots(work, async () => current)
})

// ---------- payments ----------

exports.listPayments = bookingRoute({ perm: 'booking.read', store: true }, async ({ booking, store, params }) => {
  const row = await readBooking(booking, store, params.id)
  const rows = await db.booking_payment.findAll({ where: { bookingId: row.id }, order: [['id', 'ASC']] })
  return { data: rows.map(publicPayment) }
})

/** BR-BKG-009/-010/-016 on a locked booking. */
const assertPayment = (row, input) => {
  if (input.method !== 'cash' && !input.reference) {
    throw new BookingError('REFERENCE_REQUIRED', 'Isi nomor referensi untuk pembayaran non-tunai', 422, { field: 'reference' })
  }
  if (input.kind === 'refund') {
    if (!input.note) throw new BookingError('VALIDATION_FAILED', 'Alasan refund wajib diisi', 400, { field: 'note' })
    if (input.amount > row.paidAmount) {
      throw new BookingError('REFUND_EXCEEDS_PAID', 'Refund melebihi yang sudah dibayar', 409, { paidAmount: row.paidAmount })
    }
    return
  }
  if (row.status === 'expired') {
    throw new BookingError('HOLD_EXPIRED', 'Batas waktu bayar DP sudah lewat. Buat booking baru.', 409)
  }
  if (!EDITABLE.includes(row.status)) {
    throw new BookingError('INVALID_TRANSITION', 'Booking ini sudah tidak menerima pembayaran', 409, { from: row.status })
  }
  if (row.paidAmount + input.amount > row.total) {
    throw new BookingError('OVERPAYMENT', 'Pembayaran melebihi sisa tagihan', 409, { balanceAmount: row.total - row.paidAmount })
  }
}

exports.addPayment = bookingRoute({ perm: ['booking.manage', 'pos.sell'], store: true }, async ({ req, booking, store, user, body, params }) => {
  const input = PaymentInput.parse(body)
  if (input.kind === 'refund' && !booking.permissions.includes('booking.refund')) {
    throw new BookingError('FORBIDDEN', 'Hanya owner yang bisa mencatat refund', 403, { required: ['booking.refund'] })
  }
  const idempotencyKey = idempotencyKeyOf(req)
  const requestHash = idempotencyKey ? stableHash(input) : null
  await expireHolds(booking.tenant.id)
  return db.sequelize.transaction(async (t) => {
    const row = await lockBooking(booking, store, params.id, t)
    // Under the booking lock, so a concurrent retry sees the first payment.
    if (idempotencyKey) {
      const prior = await db.booking_payment.findOne({ where: { bookingId: row.id, idempotencyKey }, transaction: t })
      if (prior) {
        assertSameRequest(prior, requestHash)
        return withStatus(200, publicPayment(prior), { 'Idempotent-Replay': 'true' })
      }
    }
    assertPayment(row, input)
    const payment = await db.booking_payment.create(
      {
        tenantId: row.tenantId,
        bookingId: row.id,
        ...input,
        status: 'paid',
        paidAt: new Date(),
        actorUserId: user.id,
        idempotencyKey,
        requestHash
      },
      { transaction: t }
    )
    const refund = input.kind === 'refund'
    await row.update({ paidAmount: row.paidAmount + (refund ? -input.amount : input.amount), modifiedBy: user.id }, { transaction: t })
    await addHistory(
      row,
      {
        event: refund ? 'refund' : 'payment',
        fromStatus: row.status,
        reason: refund ? input.note : null,
        meta: { paymentId: payment.id, kind: input.kind, method: input.method, amount: input.amount }
      },
      user,
      t
    )
    return withStatus(201, publicPayment(payment))
  })
})

// ---------- report ----------

// BOOKING-BA §4.8, for bookings that start inside the range. Revenue is the
// money kept from completed bookings (a later refund lowers it).
exports.reportSummary = bookingRoute({ perm: 'report.read', store: true }, async ({ booking, store, query }) => {
  const { start, end } = rangeOf(store, query)
  await expireHolds(booking.tenant.id)
  const [row] = await db.sequelize.query(
    `SELECT COALESCE(SUM("paidAmount") FILTER (WHERE status = 'completed'), 0) AS revenue,
            COALESCE(SUM((SELECT SUM(p.amount) FROM "booking_payment" p
                           WHERE p."bookingId" = b.id AND p.kind = 'deposit' AND p.status = 'paid')), 0) AS "depositReceived",
            COALESCE(SUM(total - "paidAmount") FILTER (WHERE status IN ('pending_payment','confirmed','in_progress')), 0) AS outstanding,
            COUNT(*) FILTER (WHERE status <> 'draft') AS "bookingCount",
            COUNT(*) FILTER (WHERE status = 'cancelled') AS "cancelledCount",
            COUNT(*) FILTER (WHERE status = 'no_show') AS "noShowCount"
       FROM "booking" b
      WHERE "tenantId" = :tenantId AND store = :store AND "deletedAt" IS NULL
        AND "startAt" >= :start AND "startAt" < :end`,
    { replacements: { tenantId: booking.tenant.id, store: store.id, start, end }, type: db.sequelize.QueryTypes.SELECT }
  )
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]))
})
