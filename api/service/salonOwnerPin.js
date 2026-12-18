'use strict'

const { SalonError } = require('./salonContext')
const { MAX_FAILURES, LOCK_MINUTES, createOwnerPinService } = require('./ownerPin')

// Salon owner PIN (BR-SLN-015): a kasir without `pos.refund` approves a refund
// with the owner PIN of the outlet, stored in location.salonSettings. The
// attempt counter/lock behaviour is shared with Laundry in service/ownerPin.js.
const service = createOwnerPinService({
  settingsKey: 'salonSettings',
  makeError: (code, message, status, details) => new SalonError(code, message, status, details),
  invalidCode: 'OWNER_PIN_INVALID',
  lockedStatus: 429
})

module.exports = { MAX_FAILURES, LOCK_MINUTES, ...service }
