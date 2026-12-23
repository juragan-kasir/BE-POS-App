'use strict'

const { createOwnerPinService } = require('./ownerPin')

// Owner PIN of an F&B / Retail outlet (FL-13): a cashier gives a manual
// discount above the limit with it. Counter and lock are shared with Laundry
// and Salon in service/ownerPin.js.
module.exports = createOwnerPinService({
  settingsKey: 'posSettings',
  makeError: (code, message, status, details) =>
    Object.assign(new Error(message), { code, statusCode: status, details, isOwnerPinError: true }),
  invalidCode: 'OWNER_PIN_INVALID',
  lockedStatus: 423,
  notSetMessage: 'PIN owner outlet ini belum diatur. Owner bisa membuatnya di Pengaturan'
})
