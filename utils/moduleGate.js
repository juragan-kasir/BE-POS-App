'use strict'

// ENT-2 (DR-34, BR-ENT-005/006/008) — a module switched off in the Console is
// refused by the API too, for every role of the tenant. Runs once, inside the
// canonical `authorization` middleware, so no route can forget it; which paths
// belong to which module lives in utils/moduleCatalog.js.

const { effectiveModules, moduleForRequest, modulePathExists } = require('./moduleCatalog')

const MODULE_DISABLED_MESSAGE = 'Fitur belum aktif untuk usaha ini. Hubungi Juragan Kasir.'

const moduleDisabledBody = (moduleKey, message = MODULE_DISABLED_MESSAGE) => ({
  success: false,
  code: 'MODULE_DISABLED',
  module: moduleKey,
  message
})

const TENANT_ATTRIBUTES = ['id', 'businessType', 'plan', 'moduleOverrides']

const positiveId = (value) => {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * The tenant this account is working in, from persisted state only: the
 * session's selected tenant, else the home outlet's tenant, else the tenant
 * the account owns (same order as the vertical contexts). Null for platform
 * accounts and anything unbound: there is nothing to restrict.
 */
const tenantOf = async (db, account, activeTenantId = null) => {
  const options = { attributes: TENANT_ATTRIBUTES }
  const active = positiveId(activeTenantId)
  if (active) return db.tenant.findByPk(active, options)
  const homeStore = positiveId(account?.store)
  if (homeStore) {
    const outlet = await db.location.findByPk(homeStore, { attributes: ['id', 'tenantId'] })
    if (outlet?.tenantId != null) return db.tenant.findByPk(outlet.tenantId, options)
  }
  return db.tenant.findOne({ where: { ownerId: account.id }, ...options })
}

/** Enabled module keys for the apps; null = no tenant, nothing is restricted. */
const modulesFor = async (db, account, activeTenantId) => {
  const tenant = await tenantOf(db, account, activeTenantId)
  return tenant ? effectiveModules(tenant) : null
}

/** The disabled module this authenticated request belongs to, or null. */
const disabledModuleOf = async (db, req) => {
  const path = `${req.baseUrl || ''}${req.path || ''}`
  // Most requests belong to no module of any vertical: no query for them.
  if (!modulePathExists(path)) return null
  const tenant = await tenantOf(db, req.user, req.authSession?.activeTenantId)
  if (!tenant) return null
  const key = moduleForRequest(tenant.businessType, req.method, path)
  return key && !effectiveModules(tenant).includes(key) ? key : null
}

module.exports = { MODULE_DISABLED_MESSAGE, moduleDisabledBody, modulesFor, disabledModuleOf }
