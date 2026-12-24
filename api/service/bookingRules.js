'use strict'

const { MIN, DAY, zonedToUtc, localDate, weekdayOf, addDays } = require('./salonTime')

// Pure rules of a booking (BOOKING-BA §5–6): no database, no clock.

const BLOCKING_STATUSES = ['pending_payment', 'confirmed', 'in_progress']
const MAX_DAYS = 30

// `expired` is only ever set by the hold expiry, never by a user.
const TRANSITIONS = Object.freeze({
  draft: ['pending_payment', 'confirmed', 'cancelled'],
  pending_payment: ['confirmed', 'cancelled'],
  confirmed: ['in_progress', 'completed', 'cancelled', 'no_show'],
  in_progress: ['completed', 'cancelled']
})

class RuleError extends Error {
  constructor(code, message, details, status = 409) {
    super(message)
    this.code = code
    this.status = status
    this.details = details
  }
}

/** BR-BKG-007/-008: the server computes every total. */
const priceOf = (items, discount, depositAmount) => {
  const lines = items.map((i) => ({ ...i, totalPrice: i.qty * i.unitPrice }))
  const subtotal = lines.reduce((sum, i) => sum + i.totalPrice, 0)
  if (!Number.isSafeInteger(subtotal)) throw new RuleError('VALIDATION_FAILED', 'Total terlalu besar', { field: 'items' }, 400)
  if (discount > subtotal) {
    throw new RuleError('VALIDATION_FAILED', 'Diskon melebihi subtotal', { field: 'discount' }, 400)
  }
  const total = subtotal - discount
  if (depositAmount > total) {
    throw new RuleError('VALIDATION_FAILED', 'DP melebihi total', { field: 'depositAmount' }, 400)
  }
  return { lines, subtotal, discount, total, depositAmount }
}

/** BR-BKG-003 */
const assertRange = (start, end) => {
  if (end <= start) throw new RuleError('VALIDATION_FAILED', 'Waktu selesai harus setelah waktu mulai', { field: 'endAt' }, 400)
  if (end - start > MAX_DAYS * DAY) {
    throw new RuleError('VALIDATION_FAILED', `Booking maksimal ${MAX_DAYS} hari`, { field: 'endAt' }, 400)
  }
}

/** The span a booking occupies on a resource, buffers included (BR-BKG-004). */
const slotOf = (resource, start, end) => ({
  slotStart: new Date(start - resource.bufferBeforeMin * MIN),
  slotEnd: new Date(end + resource.bufferAfterMin * MIN)
})

// '23:59' is the latest time the form can say; it means the end of the day.
const closeOf = (date, endTime, tz) =>
  String(endTime).slice(0, 5) === '23:59' ? zonedToUtc(addDays(date, 1), '00:00', tz) : zonedToUtc(date, String(endTime).slice(0, 5), tz)

/**
 * BR-BKG-005: is the resource open for [start, end), in outlet local days?
 * On one day the booking must fit a single window. Over several days it must
 * start and end inside a window, and the resource must be open on every day
 * between (a rented car stays out overnight). No windows = always open.
 */
const isOpen = (windows, start, end, tz) => {
  const open = windows.filter((w) => w.available !== false)
  if (!windows.length) return true
  const spans = (date) =>
    open
      .filter((w) => w.dayOfWeek === weekdayOf(date))
      .map((w) => ({ from: zonedToUtc(date, String(w.startTime).slice(0, 5), tz), to: closeOf(date, w.endTime, tz) }))
  const first = localDate(start, tz)
  const last = localDate(end - 1, tz) // an end at 00:00 belongs to the day before
  if (first === last) return spans(first).some((s) => start >= s.from && end <= s.to)
  if (!spans(first).some((s) => start >= s.from && start < s.to)) return false
  if (!spans(last).some((s) => end > s.from && end <= s.to)) return false
  for (let day = addDays(first, 1); day < last; day = addDays(day, 1)) {
    if (!spans(day).length) return false
  }
  return true
}

/** §5 state machine + the money gates (BR-BKG-011/-012). */
const assertTransition = (booking, to) => {
  if (booking.status === 'expired') {
    throw new RuleError('HOLD_EXPIRED', 'Batas waktu bayar DP sudah lewat. Buat booking baru.', { from: 'expired' })
  }
  if (!(TRANSITIONS[booking.status] || []).includes(to)) {
    throw new RuleError('INVALID_TRANSITION', 'Status booking tidak bisa diubah ke pilihan itu', { from: booking.status, to })
  }
  if (to === 'confirmed' && booking.paidAmount < booking.depositAmount) {
    throw new RuleError('DEPOSIT_REQUIRED', 'DP belum dibayar. Catat pembayaran DP dulu, lalu konfirmasi.', {
      depositAmount: booking.depositAmount,
      paidAmount: booking.paidAmount
    })
  }
  if (to === 'completed' && booking.paidAmount < booking.total) {
    throw new RuleError('PAYMENT_REQUIRED', 'Sisa pembayaran belum lunas', { balanceAmount: booking.total - booking.paidAmount })
  }
}

module.exports = { BLOCKING_STATUSES, TRANSITIONS, RuleError, priceOf, assertRange, slotOf, isOpen, assertTransition }
