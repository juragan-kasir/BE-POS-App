'use strict'

// G-06 (T-2): the session credential travels in an HttpOnly cookie, so page
// scripts (and an XSS payload) can never read it. The Bearer header stays
// accepted for clients that keep the token themselves (vertical apps, MCP,
// scripts) and for FE-POS until it switches to `withCredentials`.
//
// SameSite: 'lax' by default, which works when the front end and the API
// share a site (pos.juragankasir.com ↔ be.juragankasir.com). Deployments on
// two *.vercel.app hosts are cross-site (vercel.app is a public suffix) and
// need SESSION_COOKIE_SAMESITE=none, which forces Secure. SESSION_COOKIE_DOMAIN
// is optional (host-only cookie when unset).

const SESSION_COOKIE = 'token'
const SAME_SITE_VALUES = new Set(['lax', 'strict', 'none'])

const sameSite = () => {
  const value = String(process.env.SESSION_COOKIE_SAMESITE || 'lax').toLowerCase()
  return SAME_SITE_VALUES.has(value) ? value : 'lax'
}

const baseOptions = () => {
  const site = sameSite()
  const secure =
    site === 'none' ||
    process.env.NODE_ENV === 'production' ||
    process.env.SESSION_COOKIE_SECURE === 'true'
  return {
    httpOnly: true,
    secure,
    sameSite: site,
    path: '/',
    ...(process.env.SESSION_COOKIE_DOMAIN ? { domain: process.env.SESSION_COOKIE_DOMAIN } : {})
  }
}

// `expSeconds` is the credential's exp claim. A remembered login keeps the
// cookie until then; otherwise it is a browser-session cookie (the token
// itself still expires at exp).
const setSessionCookie = (res, token, { expSeconds, remember } = {}) => {
  const options = baseOptions()
  if (remember && Number.isFinite(expSeconds)) options.expires = new Date(expSeconds * 1000)
  res.cookie(SESSION_COOKIE, token, options)
}

// Same attributes as when set, or browsers keep the cookie.
const clearSessionCookie = (res) => {
  res.clearCookie(SESSION_COOKIE, baseOptions())
}

module.exports = { SESSION_COOKIE, setSessionCookie, clearSessionCookie, sessionCookieBaseOptions: baseOptions }
