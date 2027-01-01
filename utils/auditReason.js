'use strict'

// A reason is free text and auditLog is append-only, so a credential typed
// there stays. These actions are the ones where an admin has one at hand.
const CREDENTIAL_ACTIONS = new Set([
  'set_password',
  'reset_password',
  'password_link',
  'reset_pin',
  'add_owner'
])

const REASON_MESSAGE =
  'Alasan tidak boleh memuat password, PIN, atau username. Tulis alasannya saja.'
const HIDDEN_REASON = '[disembunyikan: mirip password]'

// "password: abc", "pass=abc", "PIN 123456"
const LABELLED =
  /\b(?:password|pass|pwd|pw|sandi|pin)\s*[:=]\s*\S|\bpin\s+\d{4,8}\b/i
const URL_OR_EMAIL = /^(?:https?:\/\/\S+|[^@\s]+@[^@\s]+\.[a-z]{2,})$/i
const TICKET = /^[A-Z]{2,}-\d+$/

const wordLooksLikeCredential = (raw) => {
  const word = raw.replace(/^[("'[]+|[)"'\].,;:!?]+$/g, '')
  if (word.length < 8 || URL_OR_EMAIL.test(word) || TICKET.test(word)) {
    return false
  }
  return /[a-z]/i.test(word) && /[\d@#$%^&*]/.test(word.slice(1))
}

const looksLikeCredential = (reason) =>
  LABELLED.test(reason) || reason.split(/\s+/).some(wordLooksLikeCredential)

const containsPassword = (reason, password) => {
  const needle = String(password || '')
    .trim()
    .toLowerCase()
  return needle !== '' && reason.toLowerCase().includes(needle)
}

// A username such as "owner" or "ayu" is also an ordinary word, so without a
// digit or separator it only counts when written as "@owner".
const mentionsUserName = (reason, userName) => {
  const name = String(userName || '').trim()
  if (!name) return false
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prefix = /^[a-z]+$/i.test(name) ? '@' : '@?'
  return new RegExp(
    `(?<![a-z0-9._-])${prefix}${escaped}(?![a-z0-9_@-]|\\.[a-z0-9])`,
    'i'
  ).test(reason)
}

// Rows written before this rule cannot be edited; hide them on the way out.
const safeReason = (action, reason) => {
  if (!reason) return null
  return CREDENTIAL_ACTIONS.has(action) && looksLikeCredential(reason)
    ? HIDDEN_REASON
    : reason
}

module.exports = {
  REASON_MESSAGE,
  looksLikeCredential,
  containsPassword,
  mentionsUserName,
  safeReason
}
