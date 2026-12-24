'use strict'

const db = require('../../db/models')
const { tenantOfStorelessOwner } = require('../../utils/ownerAccounts')
const { bookingRoleOf, bookingPermissionsOf } = require('../../utils/bookingCapabilities')

// Who is calling a /booking/* route (BOOKING-BA DR-BKG-01, -14): their booking
// tenant, canonical role, permissions and the outlets they may address. Read
// from the authenticated user only, never from request input. Mirrors
// api/service/salonContext.js.

class BookingError extends Error {
  constructor(code, message, status = 409, details) {
    super(message)
    this.code = code
    this.status = status
    this.details = details
  }
}

// DR-BKG-07/-08/-10 defaults, for what tenant.bookingSettings (B43) leaves out.
const DEFAULT_TENANT_SETTINGS = Object.freeze({
  dpPercentDefault: 30,
  cancelCutoffHours: 72,
  holdHours: 24,
  currency: 'IDR'
})
const DEFAULT_PROFILE = 'mixed'
const DEFAULT_OPEN_TIME = '09:00'
const DEFAULT_CLOSE_TIME = '21:00'

const settingsOf = (tenant) => {
  const { profile: _profile, ...stored } = tenant.bookingSettings || {}
  return { ...DEFAULT_TENANT_SETTINGS, ...stored }
}

/** Contract `Tenant` (FE-BOOKING-App src/api/contract.ts). */
const publicTenant = (tenant) => ({
  id: String(tenant.id),
  name: tenant.name,
  profile: tenant.bookingSettings?.profile || DEFAULT_PROFILE,
  settings: settingsOf(tenant)
})

// Provisioning writes one {open, close} per weekday; the first open day is
// the outlet's opening hours for the booking app.
const openingHoursOf = (location) => {
  const days = Array.isArray(location.openingHours) ? location.openingHours : []
  const open = days.find((d) => d && d.isOpen !== false && d.open && d.close)
  return {
    openTime: open ? String(open.open).slice(0, 5) : DEFAULT_OPEN_TIME,
    closeTime: open ? String(open.close).slice(0, 5) : DEFAULT_CLOSE_TIME
  }
}

/** Contract `Store`. */
const publicStore = (location) => ({
  id: String(location.id),
  name: location.name || '',
  address: location.detailLocation || location.address || '',
  phone: location.phoneNumber || '',
  timezone: location.timezone || 'Asia/Jakarta',
  ...openingHoursOf(location),
  active: location.status !== 'inactive'
})

const findTenantOf = async (user) => {
  const ownStore = Number(user.store)
  if (Number.isInteger(ownStore) && ownStore > 0) {
    const location = await db.location.findByPk(ownStore, { attributes: ['id', 'tenantId'] })
    if (location?.tenantId != null) return db.tenant.findByPk(location.tenantId)
  }
  if (user.roleType === 'super_admin') return db.tenant.findOne({ where: { ownerId: user.id } })
  return null
}

/**
 * Resolve the booking actor once per request (cached on req.booking).
 * No role or no tenant → 403 FORBIDDEN; a tenant of another vertical →
 * 409 NOT_BOOKING_STORE (BR-BKG-001).
 */
const resolveBookingActor = async (req) => {
  if (req.booking) return req.booking
  const user = req.user
  // Before the first outlet an owner is still a store-less admin.
  const newOwnerTenant = await tenantOfStorelessOwner(user)
  const actor = newOwnerTenant ? { roleType: 'super_admin' } : user
  const canonicalRole = bookingRoleOf(actor)
  if (!canonicalRole) throw new BookingError('FORBIDDEN', 'Akun ini tidak punya akses booking', 403)
  const tenant = newOwnerTenant || (await findTenantOf(user))
  if (!tenant) throw new BookingError('FORBIDDEN', 'Akun ini belum terhubung ke usaha', 403)
  if (tenant.businessType !== 'booking') {
    throw new BookingError('NOT_BOOKING_STORE', 'Akun ini bukan milik usaha booking', 409, {
      businessType: tenant.businessType || null
    })
  }
  const tenantStores = await db.location.findAll({
    where: { tenantId: tenant.id, businessType: 'booking' },
    order: [['id', 'ASC']]
  })
  // Owner: every booking outlet of the tenant. Others: their own outlet.
  const stores =
    canonicalRole === 'owner' ? tenantStores : tenantStores.filter((s) => Number(s.id) === Number(user.store))
  req.booking = {
    user,
    tenant,
    canonicalRole,
    permissions: [...bookingPermissionsOf(actor)],
    stores
  }
  return req.booking
}

/**
 * The outlet a request acts on: `?store=` (or body.storeId / body.store),
 * which must be one of the actor's outlets. Without one, a single-outlet
 * actor uses theirs.
 */
const resolveBookingStore = (booking, requested) => {
  const raw = requested === undefined || requested === null || requested === '' ? null : String(requested)
  if (raw == null) {
    if (booking.stores.length === 1) return booking.stores[0]
    throw new BookingError('FORBIDDEN', 'Pilih outlet terlebih dahulu', 403, { store: null })
  }
  const store = booking.stores.find((s) => String(s.id) === raw)
  if (!store) throw new BookingError('FORBIDDEN', 'Outlet di luar akses kamu', 403, { store: raw })
  return store
}

module.exports = {
  BookingError,
  DEFAULT_TENANT_SETTINGS,
  DEFAULT_PROFILE,
  settingsOf,
  publicTenant,
  publicStore,
  resolveBookingActor,
  resolveBookingStore
}
