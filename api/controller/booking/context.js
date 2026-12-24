'use strict'

const { bookingRoute } = require('./http')
const { effectiveModules } = require('../../../utils/moduleCatalog')
const { publicTenant, publicStore } = require('../../service/bookingContext')

// GET /booking/context — contract `AuthContext` for FE-BOOKING-App: the menu
// is built from these permissions (BOOKING-BA §3), never from the role string.
exports.getContext = bookingRoute({}, async ({ user, booking }) => ({
  user: {
    id: String(user.id),
    name: user.fullName || user.userName,
    username: user.userName,
    mustChangePassword: Boolean(user.mustChangePassword),
    role: booking.canonicalRole,
    storeIds: booking.stores.map((s) => String(s.id))
  },
  tenant: publicTenant(booking.tenant),
  permissions: booking.permissions,
  modules: effectiveModules(booking.tenant),
  stores: booking.stores.map(publicStore)
}))
