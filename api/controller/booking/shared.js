'use strict'

const crypto = require('crypto')
const db = require('../../../db/models')
const { BookingError } = require('../../service/bookingContext')
const { canonicalPhone } = require('../../../utils/memberIdentity')

// Small helpers shared by the /booking/* controllers.

/** Route id → positive integer, or NOT_FOUND (ids are strings in the contract). */
const idParam = (value, message = 'Data tidak ditemukan') => {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) throw notFound(message)
  return n
}

const notFound = (message) => new BookingError('NOT_FOUND', message, 404)

const toE164 = (phone, field) => {
  try {
    return canonicalPhone(phone)
  } catch {
    throw new BookingError('VALIDATION_FAILED', 'Nomor HP tidak valid', 400, { field })
  }
}

/** '+628123…' → '08123…'; other countries keep their + form. */
const localPhone = (phone) => (phone && phone.startsWith('+62') ? `0${phone.slice(3)}` : phone || '')

const pgCode = (err) => err?.parent?.code || err?.original?.code
const pgConstraint = (err) => err?.parent?.constraint || err?.original?.constraint || ''

const stableHash = (value) => {
  const norm = (v) =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
        : v
  return crypto.createHash('sha256').update(JSON.stringify(norm(value))).digest('hex')
}

/** Optional `Idempotency-Key` header (a retry then returns the first result). */
const idempotencyKeyOf = (req) => {
  const key = String(req.get('Idempotency-Key') || '').trim()
  if (key.length > 100) throw new BookingError('VALIDATION_FAILED', 'Idempotency-Key terlalu panjang', 400)
  return key || null
}

/** Same key + same body → replay; same key + other body → 409. */
const assertSameRequest = (prior, requestHash) => {
  if (prior.requestHash !== requestHash) {
    throw new BookingError('IDEMPOTENCY_MISMATCH', 'Kunci idempotensi dipakai untuk isi berbeda', 409)
  }
}

const addHistory = (booking, entry, user, transaction) =>
  db.booking_status_history.create(
    { tenantId: booking.tenantId, bookingId: booking.id, toStatus: booking.status, actorUserId: user.id, ...entry },
    { transaction }
  )

module.exports = {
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
}
