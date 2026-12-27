'use strict'

// "Ganti usaha": one owner account, several businesses (tenants).
//
// An owner is a super_admin bound to a home outlet; its roleType is global, so
// it may only work in another business where it is an owner too. Being a
// cashier there must never turn into super_admin reach. The chosen business
// lives on the session (authorizationContextSession.activeTenantId), never in
// a header, cookie or query value.
//
// Everything outside the canonical context reads `req.user.store`. While
// another business is selected, `authorization` hydrates it with an outlet of
// THAT business (see workingStoreFor), so every such rule moves along.
const { canonicalRoleOf, isOwnerV2Enabled } = require('./ownerRoles')
const { isDemoExpired } = require('./demoExpiry')

const TENANT_ATTRIBUTES = ['id', 'name', 'status', 'deletedAt', 'businessType', 'isDemo', 'demoExpiresAt']

const positiveId = (value) => {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

const isUsable = (tenant) =>
  tenant != null && tenant.deletedAt == null && tenant.status === 'active' && !isDemoExpired(tenant)

const isOwnerAccount = (account) => account?.roleType === 'super_admin' && positiveId(account.store) != null

// Same freshness rule as the canonical resolver (T-03B, DR-03 Q8): a
// membership reactivated after this session logged in does not count for it.
const isFresh = (membership, authenticatedAt) =>
  authenticatedAt == null ||
  membership.reactivatedAt == null ||
  new Date(membership.reactivatedAt).getTime() < new Date(authenticatedAt).getTime()

const isOwnerMembership = (membership, authenticatedAt) =>
  membership.status === 'ACTIVE' &&
  canonicalRoleOf(membership.role) === 'owner' &&
  (membership.role !== 'owner' || isOwnerV2Enabled()) &&
  isUsable(membership.tenant) &&
  isFresh(membership, authenticatedAt)

const ownedMemberships = async (db, userId, authenticatedAt, where = {}) => {
  const rows = await db.tenantMembership.findAll({
    where: { ...where, userId },
    include: [{ model: db.tenant, as: 'tenant', attributes: TENANT_ATTRIBUTES, required: false }]
  })
  return rows.filter((m) => isOwnerMembership(m, authenticatedAt))
}

const homeTenantIdOf = async (db, account) => {
  const home = await db.location.findByPk(positiveId(account.store), { attributes: ['id', 'tenantId'] })
  return positiveId(home?.tenantId)
}

// The outlet a business opens with: an active one first, then the oldest.
const firstOutlet = async (db, tenantId) => {
  const outlets = await db.location.findAll({ where: { tenantId }, attributes: ['id', 'name', 'status', 'businessType'], order: [['id', 'ASC']] })
  return outlets.find((o) => o.status === 'active') || outlets[0] || null
}

/**
 * The outlet `req.user.store` stands for in this session.
 *   { store }        home outlet, or an outlet of the selected business
 *   { stale: true }  the selected business may no longer be opened (membership
 *                    ended, business suspended)
 * A business without an outlet has nothing to work from: the home outlet stays.
 */
const workingStoreFor = async (db, account, session) => {
  const selected = positiveId(session?.activeTenantId)
  if (selected == null || !isOwnerAccount(account)) return { store: account.store }
  if (selected === (await homeTenantIdOf(db, account))) return { store: account.store }
  const [membership] = await ownedMemberships(db, account.id, session.createdAt, { tenantId: selected })
  if (!membership) return { stale: true }
  // Never null: a super_admin without a store is the platform administrator.
  return { store: (await firstOutlet(db, selected))?.id ?? account.store }
}

/** The businesses this owner may open, home first, then by name. */
const ownedBusinesses = async (db, account, session) => {
  if (!isOwnerAccount(account)) return []
  const homeId = await homeTenantIdOf(db, account)
  const memberships = await ownedMemberships(db, account.id, session?.createdAt)
  const tenants = new Map(memberships.map((m) => [Number(m.tenantId), m.tenant]))
  const rows = await Promise.all(
    [...tenants].map(async ([id, tenant]) => {
      const outlet =
        id === homeId
          ? await db.location.findByPk(positiveId(account.store), { attributes: ['id', 'name', 'businessType'] })
          : await firstOutlet(db, id)
      return {
        id,
        name: tenant.name,
        // Older tenants carry no type of their own; their outlet always does.
        businessType: tenant.businessType ?? outlet?.businessType ?? null,
        isHome: id === homeId,
        storeId: positiveId(outlet?.id),
        storeName: outlet?.name ?? null
      }
    })
  )
  // Made by the owner before new businesses were given a type: same kind as home.
  const homeType = rows.find((b) => b.isHome)?.businessType ?? null
  for (const row of rows) row.businessType ??= homeType
  return rows.sort((a, b) => Number(b.isHome) - Number(a.isHome) || String(a.name).localeCompare(String(b.name)))
}

module.exports = { isOwnerAccount, workingStoreFor, ownedBusinesses }
