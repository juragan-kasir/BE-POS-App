'use strict'

// Booking permissions (BOOKING-BA §3, DR-BKG-14). Same interim scheme as
// utils/salonCapabilities.js: AUTHZ_OWNER_V2 is off, so the legacy roleType
// maps to a canonical booking role, and GET /booking/context serves the same
// list FE-BOOKING-App builds its menu from. Mirrors FE-BOOKING-App
// src/api/contract.ts PERMISSIONS.

const BOOKING_PERMISSIONS = Object.freeze([
  'catalog.read',
  'catalog.manage',
  'resource.read',
  'resource.manage',
  'member.read',
  'member.manage',
  'booking.read',
  'booking.manage',
  'booking.refund',
  'pos.sell',
  'shift.manage',
  'report.read',
  'settings.manage',
  'outlet.manage'
])

// roleType → booking canonical role (the owner is the store-bound super_admin
// provisioning creates).
const CANONICAL_BY_ROLE_TYPE = Object.freeze({
  super_admin: 'owner',
  admin: 'admin',
  kasir: 'kasir',
  user: 'staff'
})

const keep = (list) => Object.freeze(BOOKING_PERMISSIONS.filter((p) => list.includes(p)))

const BOOKING_ROLE_PERMISSIONS = Object.freeze({
  owner: BOOKING_PERMISSIONS,
  // Admin: everything except refunds (OQ-BKG-06), tenant settings and outlets.
  admin: Object.freeze(
    BOOKING_PERMISSIONS.filter((p) => !['booking.refund', 'settings.manage', 'outlet.manage'].includes(p))
  ),
  // Kasir: schedule, create bookings, take payments; no catalog/resource edits.
  kasir: keep(['catalog.read', 'resource.read', 'member.read', 'member.manage', 'booking.read', 'booking.manage', 'pos.sell']),
  // Crew / MUA: read the schedule (own bookings are narrowed by the handlers).
  staff: keep(['resource.read', 'booking.read'])
})

const bookingRoleOf = (user) => CANONICAL_BY_ROLE_TYPE[user?.roleType] || null

const bookingPermissionsOf = (user) => {
  const role = bookingRoleOf(user)
  return role ? BOOKING_ROLE_PERMISSIONS[role] : []
}

/** True when the user holds at least one of the permissions. */
const hasBookingPermission = (user, permission) => {
  const need = Array.isArray(permission) ? permission : [permission]
  const held = bookingPermissionsOf(user)
  return need.some((p) => held.includes(p))
}

module.exports = {
  BOOKING_PERMISSIONS,
  BOOKING_ROLE_PERMISSIONS,
  CANONICAL_BY_ROLE_TYPE,
  bookingRoleOf,
  bookingPermissionsOf,
  hasBookingPermission
}
