'use strict'

// VC-01 G1: the provision response tells the operator which frontend the new
// tenant opens on. The URLs are per-vertical build artefacts, so they are
// configured (Vercel/Railway env) with a stable demo fallback so a missing
// env var never blocks provisioning.
const DEFAULT_APP_URL = Object.freeze({
  fnb: 'https://demo.juragankasir.com/fnb',
  retail: 'https://demo.juragankasir.com/retail',
  laundry: 'https://demo.juragankasir.com/laundry',
  salon: 'https://demo.juragankasir.com/salon',
  bakery: 'https://demo.juragankasir.com/bakery',
  // DR-32: FE-BOOKING-App has no demo.juragankasir.com path yet.
  booking: 'https://fe-booking-app-three.vercel.app'
})

const ENV_KEY = Object.freeze({
  fnb: 'APP_URL_FNB',
  retail: 'APP_URL_RETAIL',
  laundry: 'APP_URL_LAUNDRY',
  salon: 'APP_URL_SALON',
  bakery: 'APP_URL_BAKERY',
  booking: 'APP_URL_BOOKING'
})

function appUrlFor(businessType) {
  const type = String(businessType || '').toLowerCase()
  const key = ENV_KEY[type]
  if (!key) return null
  const configured = process.env[key]
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return DEFAULT_APP_URL[type]
}

module.exports = { appUrlFor, DEFAULT_APP_URL }
