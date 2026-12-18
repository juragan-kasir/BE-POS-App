'use strict'

const { createOwnerPinService } = require('./ownerPin')

// Laundry owner PIN (BR-LDY-012): a kasir cancelling an order after RECEIVED
// must have the outlet owner's approval PIN. Shares the counter/lock behaviour
// with Salon; the response keeps Laundry's existing INVALID_OWNER_PIN code and
// uses 423 for a locked PIN with the remaining minutes.
const makeError = (code, message, status, details) => {
  const err = new Error(message)
  err.code = code
  err.statusCode = status
  if (details) err.details = details
  return err
}

module.exports = createOwnerPinService({
  settingsKey: 'laundrySettings',
  makeError,
  invalidCode: 'INVALID_OWNER_PIN',
  lockedStatus: 423
})
