const jwt = require('jsonwebtoken')
const userContext = require('./userContext')
const { SESSION_COOKIE } = require('./sessionCookie')
const { allowedOrigins, isDevLocalhost } = require('../api/utils/corsOptions')
const { isDemoExpired, demoExpiredBody } = require('./demoExpiry')
const { workingStoreFor } = require('./ownedBusinesses')
const { disabledModuleOf, moduleDisabledBody } = require('./moduleGate')

// ---------------------------------------------------------------------------
// Canonical cutover boundary (F5/TASK 6).
//
//   authentication = identity (this module verifies WHO the caller is);
//   authorization  = persisted current DB state + resolved context
//                  (utils/authContext.js + req.authContext).
//
// The following NEVER independently authorize, and are never consulted by
// the canonical path: req.user.roleType, req.user.store, req.cookies.store,
// query.storeId, body.storeId, frontend activeStore, JWT role claims, JWT
// store claims. requireRole() below remains ONLY as compatibility
// infrastructure while routes are progressively migrated — it must not
// create authority that contradicts canonical authorization, and it grants
// no canonical scope by itself (see requireCanonicalPermission).
// validateStoreAccess (utils/storeValidation.js) cannot grant authority
// either: with a resolved context it validates candidates canonically and
// fails closed. A rollback state must still fail closed unless an
// explicitly controlled migration state authorizes compatibility — there is
// no implicit legacy fallback anywhere in this module.
// ---------------------------------------------------------------------------

const setUserContext = (user) => {
  const store = userContext.getStore()
  if (store) {
    store.userId = user.id
    store.userName = user.userName
    store.fullName = user.fullName
  }
}

// G-06: an explicit Bearer header wins over the session cookie. A header
// cannot be attached by a cross-site page, so only cookie-authenticated
// requests need the CSRF origin check below.
const bearerToken = (req) => {
  const authHeader = req?.headers?.authorization
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7) || null
  }
  return null
}

const getCredential = (req) => {
  const bearer = bearerToken(req)
  if (bearer) return { token: bearer, source: 'bearer' }
  const cookie = req?.cookies?.[SESSION_COOKIE]
  if (cookie) return { token: cookie, source: 'cookie' }
  return { token: null, source: null }
}

const getToken = (req) => getCredential(req).token

// G-06 CSRF guard: a browser attaches the session cookie to any request to
// this API, including one fired by another page (SameSite=Lax still allows
// it from a same-site host, SameSite=None from anywhere). A state-changing
// request authenticated by the cookie must therefore come from an allowed
// front end: its Origin must be on the CORS allowlist. Browsers send Origin
// on every cross-origin and every non-GET same-origin request; a missing
// Origin on a cookie-authenticated write is refused.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const isAllowedOrigin = (origin) =>
  Boolean(origin) && (allowedOrigins.includes(origin) || isDevLocalhost(origin))
const csrfOriginRejected = (req, source) =>
  source === 'cookie' &&
  !SAFE_METHODS.has(String(req.method || 'GET').toUpperCase()) &&
  !isAllowedOrigin(req.headers?.origin)

const STALE_TENANT = Object.freeze({
  message: 'Context tenant is no longer authorized',
  code: 'STALE_TENANT_CONTEXT',
  reason: 'foreign-or-inactive-tenant'
})
// The only requests a session stuck in a closed business may still make: open
// another business, or log out.
const LEAVE_TENANT_PATHS = new Set(['/auth/context/tenant', '/auth/logout'])
const leavesTenant = (req) =>
  req.method === 'POST' && LEAVE_TENANT_PATHS.has(`${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, ''))

const SESSION_INVALID = { message: 'Session revoked or expired', code: 'SESSION_INVALID' }

// Account columns legacy authorization reads; hydrated into req.user.
const ACCOUNT_ATTRIBUTES = ['id', 'userName', 'fullName', 'roleType', 'roleId', 'store', 'status', 'disabledAt', 'deletedAt', 'mustChangePassword']

// G-15: a suspended (or soft-deleted) tenant authorizes nothing — including
// through the legacy routes that only run `authorization` and never resolve a
// canonical tenant context. Tenant bindings are read from persisted state
// only: the tenant of the account's home store (user.store) plus every tenant
// membership. An account bound to at least one active tenant stays valid; one
// bound only to non-active tenants is denied. Platform actors are exempt (a
// global super_admin, or an ACTIVE platform_admin grant): they administer
// tenants and must be able to reactivate one.
const tenantIsActive = (tenant) =>
  tenant != null && tenant.deletedAt == null && tenant.status === 'active' && !isDemoExpired(tenant)

// DR-33: an otherwise-active demo tenant whose period has passed. Told apart
// from suspension so the client can show "masa demo berakhir" (BR-ORG-010).
const isExpiredDemoOnly = (tenant) =>
  tenant != null && tenant.deletedAt == null && tenant.status === 'active' && isDemoExpired(tenant)

const TENANT_LIFECYCLE_ATTRIBUTES = ['id', 'status', 'deletedAt', 'isDemo', 'demoExpiresAt']

const positiveId = (value) => {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return Number(value)
  return null
}

const isPlatformActor = async (db, account) => {
  if (account.roleType === 'super_admin' && account.store == null) return true
  if (db.platformAdmin) {
    const grant = await db.platformAdmin.findOne({
      where: { userId: account.id, status: 'ACTIVE' },
      attributes: ['id']
    })
    if (grant) return true
  }
  return false
}

// null = tenant lifecycle does not block the credential (also the
// no-tenant-binding case). Otherwise the account is bound only to suspended,
// soft-deleted or expired-demo tenants: { demoExpired: true, demoExpiresAt }
// when every binding is an expired demo (DR-33), else { demoExpired: false }.
const tenantLifecycleBlock = async (db, account) => {
  const tenants = []
  const homeStore = positiveId(account.store)
  if (homeStore != null) {
    const store = await db.location.findByPk(homeStore, { attributes: ['id', 'tenantId'] })
    const homeTenantId = store ? positiveId(store.tenantId) : null
    if (homeTenantId != null) {
      const homeTenant = await db.tenant.findByPk(homeTenantId, {
        attributes: TENANT_LIFECYCLE_ATTRIBUTES,
        paranoid: false
      })
      // Fast path: an active home-store tenant allows without any further
      // read (the common case — no platform-grant or membership lookup).
      if (tenantIsActive(homeTenant)) return null
      if (homeTenant) tenants.push(homeTenant)
    }
  }

  // Only potentially-blocked accounts pay for the platform-grant lookup.
  if (await isPlatformActor(db, account)) return null

  const memberships = await db.tenantMembership.findAll({
    where: { userId: account.id },
    include: [
      {
        model: db.tenant,
        as: 'tenant',
        attributes: TENANT_LIFECYCLE_ATTRIBUTES,
        required: false,
        paranoid: false
      }
    ]
  })
  for (const membership of memberships) {
    if (membership.tenant) tenants.push(membership.tenant)
  }

  // No binding at all (platform/vendor account or a legacy store without a
  // tenant): not a tenant-suspension concern.
  if (tenants.length === 0) return null
  if (tenants.some(tenantIsActive)) return null
  if (tenants.every(isExpiredDemoOnly)) {
    const latest = tenants.reduce((max, t) => {
      const at = new Date(t.demoExpiresAt)
      return !max || at > max ? at : max
    }, null)
    return { demoExpired: true, demoExpiresAt: latest }
  }
  return { demoExpired: false }
}

// One query: the session row joined with its owning account. paranoid:false
// so a soft-deleted owner is seen (and denied) rather than silently absent.
const loadAuthenticatedSession = (db, sessionId) =>
  db.authorizationContextSession.findOne({
    where: { sessionId },
    include: [
      { model: db.user, as: 'user', required: false, paranoid: false, attributes: ACCOUNT_ATTRIBUTES }
    ]
  })

const deny = (status, body) => ({ ok: false, status, body })

// AUTH-1 P2 canonical authentication, shared by HTTP (`authorization`) and
// Socket.IO (P4 handshake) so both enforce one definition of a valid
// credential. The JWT proves only `id` + `sessionId`; the credential is valid
// only with a live DB session owned by that id, and the returned user is
// hydrated from the current account row — mutable JWT claims (roleType,
// roleId, store, names) never reach authorization. Order: credential →
// signature → sessionId → session+account (one query) → session live and
// owned → account eligible (disabledAt/deletedAt only; presence `status` is
// not authority) → hydrate. A lookup failure is a 500 denial, never success.
const authenticateCredential = async (token, { allowStaleTenant = false } = {}) => {
  if (!token) {
    return deny(401, { message: 'User Belum Login' })
  }

  let decoded
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET_KEY)
  } catch {
    return deny(401, { message: 'Token Tidak Valid' })
  }

  const sessionId = typeof decoded?.sessionId === 'string' ? decoded.sessionId : null
  if (!sessionId || sessionId.length < 32) {
    return deny(401, SESSION_INVALID)
  }

  let session
  try {
    session = await loadAuthenticatedSession(require('../db/models'), sessionId)
  } catch {
    return deny(500, { message: 'Internal Server Error' })
  }

  if (
    !session ||
    session.revokedAt != null ||
    new Date(session.expiresAt).getTime() <= Date.now() ||
    Number(session.userId) !== Number(decoded.id)
  ) {
    return deny(401, SESSION_INVALID)
  }

  // P1-4 contract: a missing, soft-deleted or disabled account is denied
  // with the existing authorization denial shape.
  const account = session.user
  if (
    !account ||
    account.deletedAt != null ||
    account.disabledAt != null ||
    account.status === 'draft'
  ) {
    return deny(403, { message: 'Akses Ditolak - Anda tidak memiliki izin' })
  }

  // G-15: a suspended or soft-deleted tenant authorizes nothing, on every
  // route. Same denial shape as the account-eligibility gate so tenant state
  // is not disclosed.
  let tenantBlock = null
  try {
    tenantBlock = await tenantLifecycleBlock(require('../db/models'), account)
  } catch {
    return deny(500, { message: 'Internal Server Error' })
  }
  if (tenantBlock) {
    // DR-33 exception to G-15: an expired demo says so (BR-ORG-010).
    if (tenantBlock.demoExpired) return deny(403, demoExpiredBody(tenantBlock.demoExpiresAt))
    return deny(403, { message: 'Akses Ditolak - Anda tidak memiliki izin' })
  }

  // "Ganti usaha": the outlet this session works from. A selected business
  // that may no longer be opened authorizes nothing, except leaving it.
  let working
  try {
    working = await workingStoreFor(require('../db/models'), account, session)
  } catch {
    return deny(500, { message: 'Internal Server Error' })
  }
  if (working.stale && !allowStaleTenant) return deny(403, STALE_TENANT)

  return {
    ok: true,
    session,
    user: {
      id: account.id,
      userName: account.userName,
      fullName: account.fullName,
      roleType: account.roleType,
      roleId: account.roleId,
      store: working.stale ? account.store : working.store,
      status: account.status,
      disabledAt: account.disabledAt,
      deletedAt: account.deletedAt,
      mustChangePassword: Boolean(account.mustChangePassword),
      sessionId
    }
  }
}

const authorization = async (req, res, next) => {
  const { token, source } = getCredential(req)
  if (csrfOriginRejected(req, source)) {
    return res.status(403).json({
      message: 'Request origin not allowed',
      code: 'CSRF_ORIGIN_REJECTED'
    })
  }
  const result = await authenticateCredential(token, { allowStaleTenant: leavesTenant(req) })
  if (!result.ok) {
    return res.status(result.status).json(result.body)
  }
  req.user = result.user
  req.authSession = result.session
  req.authSource = source
  setUserContext(req.user)

  // DR-34 (BR-ENT-005): a module the tenant does not own is refused here, for
  // every route behind `authorization`. The platform team is exempt; that
  // lookup is paid only by a request about to be refused.
  try {
    const db = require('../db/models')
    const moduleKey = await disabledModuleOf(db, req)
    if (moduleKey && !(await isPlatformActor(db, req.user))) {
      return res.status(403).json(moduleDisabledBody(moduleKey))
    }
  } catch (error) {
    console.error('[authorization] module check failed:', error)
    return res.status(500).json({ message: 'Internal Server Error' })
  }
  return next()
}

const requireRole = (...roles) => {
  // Role gate over the account hydrated by `authorization` (current DB
  // roleType). It never authenticates and never reads JWT claims: without
  // an authenticated session it fails closed. Grants NO canonical scope —
  // routes needing tenant/store authority must also pass the canonical gate.
  return (req, res, next) => {
    if (!req.authSession || !req.user) {
      return res.status(401).json({ message: 'User Belum Login' })
    }

    if (!roles.includes(req.user.roleType)) {
      return res.status(403).json({
        message: 'Akses Ditolak - Anda tidak memiliki izin'
      })
    }

    return next()
  }
}

// Rate-limiter support: a bearer credential exempts a request from anonymous
// throttling only when its signature and expiry verify. This is deliberately
// NOT session liveness (that needs a DB read on every request); revoked
// credentials still hit the canonical 401 on protected routes. Any other
// Authorization value — including forged or expired tokens — is anonymous.
// G-06: the session cookie is the same credential, so it exempts the same way
// (a busy POS terminal on cookie auth must not hit the anonymous limit).
const getVerifiedBearerPayload = (req) => {
  if (req && Object.prototype.hasOwnProperty.call(req, '_verifiedBearerPayload')) {
    return req._verifiedBearerPayload
  }
  const token = getToken(req)
  if (!token) return null
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET_KEY)
    if (req) req._verifiedBearerPayload = payload
    return payload
  } catch {
    if (req) req._verifiedBearerPayload = null
    return null
  }
}

const hasVerifiedBearerCredential = (req) =>
  Boolean(getVerifiedBearerPayload(req))

module.exports = authorization
module.exports.requireRole = requireRole
module.exports.setUserContext = setUserContext
module.exports.getToken = getToken
module.exports.getCredential = getCredential
module.exports.authenticateCredential = authenticateCredential
module.exports.getVerifiedBearerPayload = getVerifiedBearerPayload
module.exports.hasVerifiedBearerCredential = hasVerifiedBearerCredential
module.exports.tenantLifecycleBlock = tenantLifecycleBlock

// Canonical permission gate for migrated routes.
//
// Usage: app.get('/x', authorization, authorizationContextMiddleware,
//                 requireCanonicalPermission('store.manage',
//                   (req) => ({ tenantId: req.params.tenantId })), handler)
//
// - Resolves the context from req.authContext when attached (preferred), or
//   from persisted state for the authenticated user otherwise.
// - scopeOf(req) supplies the persisted resource's OWN tenantId/storeId
//   (loaded from the DB row — never request input as authority).
// - Denies with 401 when identity is missing/ineligible, 403 otherwise.
// - Legacy signals (JWT claims, cookies, query/body, frontend state) are
//   never consulted: they cannot satisfy this gate by themselves.
const requireCanonicalPermission = (permission, scopeOf) => {
  return async (req, res, next) => {
    try {
      const { resolveAuthorizationContext, canAccessResource } = require('./authContext')
      const db = req?.db || require('../db/models')
      let ctx = req?.authContext
      if (!ctx) {
        const userId = req?.user?.id
        if (userId == null) {
          return res.status(401).json({ message: 'User Belum Login', code: 'UNAUTHENTICATED' })
        }
        ctx = await resolveAuthorizationContext(db, { userId })
        req.authContext = ctx
      }
      if (!ctx || ctx.eligible !== true) {
        return res.status(401).json({ message: 'Unauthorized', code: 'INELIGIBLE_ACCOUNT' })
      }
      let scope = {}
      if (typeof scopeOf === 'function') {
        scope = (await scopeOf(req)) || {}
      } else if (scopeOf && typeof scopeOf === 'object') {
        scope = scopeOf
      }
      // Only persisted ownership fields participate — strip anything else so
      // a caller cannot smuggle authority through extra scope keys.
      const resource = { tenantId: scope.tenantId ?? null, storeId: scope.storeId ?? null }
      if (!canAccessResource(ctx, permission, resource)) {
        return res.status(403).json({
          message: 'Akses Ditolak - Anda tidak memiliki izin',
          code: 'FORBIDDEN'
        })
      }
      return next()
    } catch {
      return res.status(500).json({ message: 'Internal Server Error', code: 'AUTHORIZATION_ERROR' })
    }
  }
}

module.exports.requireCanonicalPermission = requireCanonicalPermission
// authentication is the identity-only contract: verify WHO, never WHAT they may do.
module.exports.authentication = authorization
