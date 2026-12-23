'use strict'

const crypto = require('crypto')
const { Op } = require('sequelize')
const { appUrlFor } = require('../../utils/appUrl')

const LINK_TTL_MS = 15 * 60 * 1000

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex')

// The app URL may point at the login page or carry a path (…/fnb); the
// set-password page sits next to it.
const setPasswordUrl = (businessType, token) => {
  const base = appUrlFor(businessType)
  if (!base) return null
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/login$/, '')}/set-password`
  url.search = ''
  url.hash = ''
  url.searchParams.set('token', token)
  return url.toString()
}

const closeOpenLinks = (db, userId, transaction) =>
  db.passwordLink.update({ usedAt: new Date() }, { where: { userId, usedAt: null }, transaction })

// The caller holds the user row lock, so two issues for one owner cannot
// both leave a live link.
const issueLink = async (db, { userId, tenant, createdBy, transaction }) => {
  const token = crypto.randomBytes(32).toString('base64url')
  const url = setPasswordUrl(tenant.businessType, token)
  if (!url) return null
  await closeOpenLinks(db, userId, transaction)
  const expiresAt = new Date(Date.now() + LINK_TTL_MS)
  await db.passwordLink.create(
    { userId, tenantId: tenant.id, tokenHash: hashToken(token), expiresAt, createdBy },
    { transaction }
  )
  return { url, expiresAt }
}

const findLiveLink = (db, token, options = {}) =>
  db.passwordLink.findOne({
    where: { tokenHash: hashToken(token), usedAt: null, expiresAt: { [Op.gt]: new Date() } },
    ...options
  })

module.exports = { LINK_TTL_MS, hashToken, setPasswordUrl, closeOpenLinks, issueLink, findLiveLink }
