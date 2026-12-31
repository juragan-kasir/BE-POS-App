'use strict'

// VC-01 G1: the provision response tells the operator which frontend the new
// tenant opens on. The URLs are per-vertical build artefacts, so they are
// configured (Vercel/Railway env) with a stable fallback so a missing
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

// UAT app links (owner, 2026-12-20). UAT BE runs on Vercel (VERCEL is set);
// production runs on Railway, so it never falls back to a UAT app whose API
// is the UAT database.
const UAT_APP_URL = Object.freeze({
  fnb: 'https://bisa-nota-demo.vercel.app/login',
  retail: 'https://fe-retail-app.vercel.app/login',
  laundry: 'https://fe-laundry-app-dusky.vercel.app/login',
  salon: 'https://fe-salon-app.vercel.app/login',
  bakery: 'https://fe-bakery-app.vercel.app',
  booking: 'https://fe-booking-app-three.vercel.app/login'
})

// The product name an owner reads next to the link.
const APP_NAME = Object.freeze({
  fnb: 'Juragan Kasir F&B',
  retail: 'Juragan Kasir Retail',
  laundry: 'Juragan Kasir Laundry',
  salon: 'Juragan Kasir Kecantikan',
  bakery: 'Juragan Kasir Katering',
  booking: 'Juragan Kasir Booking'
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
  return (process.env.VERCEL ? UAT_APP_URL : DEFAULT_APP_URL)[type]
}

module.exports = { appUrlFor, APP_NAME, DEFAULT_APP_URL, UAT_APP_URL }
