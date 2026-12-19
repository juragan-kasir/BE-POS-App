'use strict'

// DR-33 (BA §35.16, BR-ORG-008…013): demo tenants expire.
//
// The Console picks one of four periods, counted from the moment it is set.
// A demo tenant without demoExpiresAt (rows from before DR-33) never expires;
// a non-demo tenant never expires whatever the column says.

const DEMO_DURATIONS = Object.freeze({ '5d': 5, '14d': 14, '30d': 30, '60d': 60 })
const DAY_MS = 24 * 60 * 60 * 1000

const DEMO_EXPIRED_MESSAGE =
  'Masa demo usaha ini sudah berakhir. Hubungi tim Juragan Kasir untuk lanjut berlangganan.'

function demoExpiresAtFor(duration, now = new Date()) {
  const days = DEMO_DURATIONS[duration]
  if (!days) throw new Error(`unknown demo duration "${duration}"`)
  return new Date(now.getTime() + days * DAY_MS)
}

function isDemoExpired(tenant, now = new Date()) {
  if (!tenant || tenant.isDemo !== true || tenant.demoExpiresAt == null) return false
  return new Date(tenant.demoExpiresAt).getTime() <= now.getTime()
}

/** The 403 body every client gets for an expired demo (BR-ORG-010/011). */
function demoExpiredBody(demoExpiresAt, message = DEMO_EXPIRED_MESSAGE) {
  return {
    message,
    code: 'DEMO_EXPIRED',
    demoExpiresAt: demoExpiresAt ? new Date(demoExpiresAt).toISOString() : null
  }
}

module.exports = { DEMO_DURATIONS, DEMO_EXPIRED_MESSAGE, demoExpiresAtFor, isDemoExpired, demoExpiredBody }
