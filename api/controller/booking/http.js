'use strict'

const { ZodError } = require('zod')
const { hasBookingPermission } = require('../../../utils/bookingCapabilities')
const { BookingError, resolveBookingActor, resolveBookingStore } = require('../../service/bookingContext')

// One wrapper for every /booking/* handler (pattern of controller/salon/http.js):
// each route states its permission and outlet need in one place, and every
// error has the contract body { code, message, details? } (FE-BOOKING-App
// ApiErrorBody).
//
//   bookingRoute({ perm: 'booking.manage', store: true }, async (c) => …)
//
// c = { req, user, booking, store (location row | undefined), body, query, params }

const fail = (res, status, code, message, details) =>
  res.status(status).json({ code, message, ...(details ? { details } : {}) })

const bookingRoute = ({ perm = null, store = false } = {}, handler) => async (req, res) => {
  try {
    if (!req.user) return fail(res, 401, 'UNAUTHENTICATED', 'Sesi berakhir, silakan masuk lagi')
    const booking = await resolveBookingActor(req)
    if (perm && !hasBookingPermission(req.user, perm)) {
      return fail(res, 403, 'FORBIDDEN', 'Kamu tidak punya akses untuk aksi ini', {
        required: Array.isArray(perm) ? perm : [perm]
      })
    }
    const activeStore = store
      ? resolveBookingStore(booking, req.query?.store ?? req.body?.storeId ?? req.body?.store)
      : undefined
    const result = await handler({
      req,
      user: req.user,
      booking,
      store: activeStore,
      body: req.body || {},
      query: req.query || {},
      params: req.params || {}
    })
    if (result && result.__status) {
      if (result.headers) res.set(result.headers)
      return res.status(result.__status).json(result.body)
    }
    return res.status(200).json(result ?? { ok: true })
  } catch (err) {
    if (err instanceof BookingError) return fail(res, err.status, err.code, err.message, err.details)
    if (err instanceof ZodError) {
      return fail(res, 400, 'VALIDATION_FAILED', 'Data tidak valid', {
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      })
    }
    console.error('[booking]', err)
    return fail(res, 500, 'INTERNAL_ERROR', 'Terjadi kesalahan server')
  }
}

/** Reply with another status (and optional headers): return withStatus(201, body). */
const withStatus = (status, body, headers) => ({ __status: status, body, headers })

module.exports = { bookingRoute, withStatus, fail }
