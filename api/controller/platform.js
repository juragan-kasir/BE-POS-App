'use strict'

const { isDeepStrictEqual } = require('node:util')
const { Op } = require('sequelize')
const db = require('../../db/models')
const { provisionTenantSchema, demoSettingSchema, platformReasonSchema, credentialReasonSchema, setOwnerPasswordSchema, updateTenantSchema, createOutletSchema, addOwnerSchema, resetPinSchema, tenantModulesSchema, moduleOverrideIssues, BUSINESS_TYPES } = require('../validation/platformSchemas')
const { demoExpiresAtFor, isDemoExpired } = require('../../utils/demoExpiry')
const { PLANS, PLAN_LABELS, DEFAULT_PLAN, catalogFor, effectiveModules, normalizeOverrides } = require('../../utils/moduleCatalog')
const { APP_NAME, appUrlFor } = require('../../utils/appUrl')
const { recordAudit } = require('../../utils/auditLog')
const { PLATFORM_SOURCE, isPlatformAction, changesBetween, objectOf } = require('../../utils/auditView')
const { REASON_MESSAGE, mentionsUserName, safeReason } = require('../../utils/auditReason')
const { normalizeTenantCode } = require('../service/tenantIdentity')
const { provision, generatePassword, generatePin, generateEmployeeId } = require('../service/tenantProvisioningService')
const { createOutletForTenant } = require('../service/outletProvisioning')
const { createOwnerPinService } = require('../service/ownerPin')
const { bindTenantOwners, ownerAccountFields } = require('../../utils/ownerAccounts')
const { createMembership } = require('../service/membershipAssignmentService')
const { revokeAllUserSessions } = require('../../utils/authorizationContextMiddleware')
const { disconnectUser } = require('../service/socket')
const { lockUserMemberships } = require('../../utils/membershipLocks')
const { issueLink, closeOpenLinks } = require('../service/passwordLink')

const IDEMPOTENCY_KEY_MAX = 255

// POST /platform/tenants/provision  (vc01-g1)
async function provisionTenant(req, res) {
  const idempotencyKey = String(req.get('Idempotency-Key') || '').trim()
  if (!idempotencyKey || idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
    return res.status(422).json({
      success: false,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: `Idempotency-Key header is required (1-${IDEMPOTENCY_KEY_MAX} chars)`
    })
  }

  const parsed = provisionTenantSchema.safeParse(req.body || {})
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      }
    })
  }

  const actor = {
    userId: req.user?.id,
    name: req.user?.userName ?? null,
    // The platform gate already proved isPlatformAdmin; the membership service
    // only accepts platform_admin to introduce a previously unrelated owner.
    role: 'platform_admin',
    tenantId: req.authContext?.activeTenantId ?? null,
    storeId: req.authContext?.activeStoreId ?? null
  }

  try {
    const result = await provision({ req, actor, idempotencyKey, input: parsed.data })
    // The 201 carries one-time passwords, as in addOwner.
    res.set('Cache-Control', 'no-store')
    return res.status(result.status).json(result.body)
  } catch (err) {
    if (err?.status && err?.body) return res.status(err.status).json(err.body)
    console.error('[platform] provision tenant failed:', err)
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Internal Server Error' })
  }
}

// GET /platform/availability?tenantCode=&userName=  (vc01-g3)
// true = free. Normalized the same way provisioning stores code/userName.
async function availability(req, res) {
  const rawCode = typeof req.query.tenantCode === 'string' ? req.query.tenantCode : ''
  const rawName = typeof req.query.userName === 'string' ? req.query.userName : ''
  const code = normalizeTenantCode(rawCode)
  const userName = rawName.trim().toLowerCase()

  const [tenant, user] = await Promise.all([
    code ? db.tenant.findOne({ where: { code }, paranoid: false }) : null,
    userName ? db.user.findOne({ where: { userName }, paranoid: false }) : null
  ])

  return res.status(200).json({ tenantCode: !tenant, userName: !user })
}

// GET /platform/tenants?search=&businessType=&status=&isDemo=&page=&pageSize=  (vc01-g4)
// Platform list. lastActivityAt = latest commerce order across the tenant's
// order tables (POS, bakery, laundry, salon).
const PAGE_SIZE_DEFAULT = 20
const PAGE_SIZE_MAX = 100

const positiveInt = (value, fallback) => {
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const parseIsDemo = (value) => {
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

const countByTenant = (rows) => {
  const out = new Map()
  for (const row of rows) out.set(Number(row.tenantId), Number(row.count))
  return out
}

const activityByTenant = (model, tenantIds) =>
  model.findAll({
    attributes: ['tenantId', [db.sequelize.fn('MAX', db.sequelize.col('createdAt')), 'last']],
    where: { tenantId: { [Op.in]: tenantIds } },
    group: ['tenantId'],
    raw: true
  })

async function summariesFor(rows) {
  if (!rows.length) return []
  const ids = rows.map((t) => t.id)
  const ownerIds = [...new Set(rows.map((t) => t.ownerId).filter((id) => id != null))]

  const [outletRows, ownerCountRows, owners, ...activityGroups] = await Promise.all([
    db.location.findAll({
      attributes: ['tenantId', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
      where: { tenantId: { [Op.in]: ids } },
      group: ['tenantId'],
      raw: true
    }),
    db.tenantMembership.findAll({
      attributes: ['tenantId', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
      where: { tenantId: { [Op.in]: ids }, role: 'tenant_admin', status: 'ACTIVE' },
      group: ['tenantId'],
      raw: true
    }),
    ownerIds.length
      ? db.user.findAll({
          where: { id: { [Op.in]: ownerIds } },
          attributes: ['id', 'fullName', 'userName'],
          raw: true
        })
      : [],
    activityByTenant(db.order, ids),
    activityByTenant(db.bakery_order, ids),
    activityByTenant(db.laundry_order, ids),
    activityByTenant(db.salon_order, ids)
  ])

  const outletCounts = countByTenant(outletRows)
  const ownerCounts = countByTenant(ownerCountRows)
  const ownersById = new Map(owners.map((o) => [Number(o.id), o]))
  const lastActivity = new Map()
  for (const group of activityGroups) {
    for (const row of group) {
      if (!row.last) continue
      const tenantId = Number(row.tenantId)
      const when = new Date(row.last)
      const prev = lastActivity.get(tenantId)
      if (!prev || when > prev) lastActivity.set(tenantId, when)
    }
  }

  return rows.map((t) => {
    const owner = t.ownerId != null ? ownersById.get(Number(t.ownerId)) : null
    return {
      id: t.id,
      code: t.code,
      name: t.name,
      businessType: t.businessType || 'fnb',
      status: t.status,
      isDemo: t.isDemo === true,
      demoExpiresAt: t.demoExpiresAt || null,
      demoExpired: isDemoExpired(t),
      plan: t.plan || null,
      modulesCustomized: t.moduleOverrides != null,
      outletCount: outletCounts.get(t.id) || 0,
      ownerCount: ownerCounts.get(t.id) || 0,
      owner: owner ? { id: owner.id, fullName: owner.fullName, userName: owner.userName } : null,
      createdAt: t.createdAt,
      lastActivityAt: lastActivity.get(t.id) || null
    }
  })
}

// The filters shared by the per-business and per-owner lists.
async function tenantWhere(query) {
  const where = {}
  const status = typeof query.status === 'string' ? query.status : ''
  if (status === 'active' || status === 'suspended') where.status = status
  const businessType = typeof query.businessType === 'string' ? query.businessType : ''
  if (BUSINESS_TYPES.includes(businessType)) where.businessType = businessType
  const isDemo = parseIsDemo(query.isDemo)
  if (isDemo !== undefined) where.isDemo = isDemo
  // DR-34: 'none' = tenants without a plan (every module on).
  const plan = typeof query.plan === 'string' ? query.plan : ''
  if (PLANS.includes(plan)) where.plan = plan
  else if (plan === 'none') where.plan = null

  const search = typeof query.search === 'string' ? query.search.trim() : ''
  if (search) {
    const like = { [Op.iLike]: `%${search}%` }
    const ownerMatches = await db.user.findAll({
      where: { [Op.or]: [{ userName: like }, { fullName: like }] },
      attributes: ['id'],
      raw: true
    })
    where[Op.or] = [
      { name: like },
      { code: like },
      { ownerId: { [Op.in]: ownerMatches.map((row) => row.id) } }
    ]
  }
  return where
}

async function listTenants(req, res) {
  const page = positiveInt(req.query.page, 1)
  const pageSize = Math.min(PAGE_SIZE_MAX, positiveInt(req.query.pageSize, PAGE_SIZE_DEFAULT))
  const where = await tenantWhere(req.query)

  const { rows, count } = await db.tenant.findAndCountAll({
    where,
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit: pageSize,
    offset: (page - 1) * pageSize
  })

  const items = await summariesFor(rows)
  return res.status(200).json({ items, page, pageSize, total: count })
}

// GET /platform/owners — same filters as /tenants, one item per owner, so an
// owner's businesses are never split across pages. The filters pick which
// businesses are listed; tenantCount and outletCount are the owner's full
// totals. A tenant without an owner is an item of its own.
async function listOwners(req, res) {
  const page = positiveInt(req.query.page, 1)
  const pageSize = Math.min(PAGE_SIZE_MAX, positiveInt(req.query.pageSize, PAGE_SIZE_DEFAULT))

  const matches = await db.tenant.findAll({
    where: await tenantWhere(req.query),
    attributes: ['id', 'ownerId'],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    raw: true
  })
  const groups = new Map()
  for (const row of matches) {
    const key = row.ownerId == null ? `tenant-${row.id}` : `owner-${row.ownerId}`
    if (!groups.has(key)) groups.set(key, { key, ownerId: row.ownerId, ids: [] })
    groups.get(key).ids.push(row.id)
  }
  const shown = [...groups.values()].slice((page - 1) * pageSize, page * pageSize)
  const ownerIds = shown.map((g) => g.ownerId).filter((id) => id != null)

  const [rows, owned] = await Promise.all([
    db.tenant.findAll({ where: { id: { [Op.in]: shown.flatMap((g) => g.ids) } } }),
    db.tenant.findAll({ where: { ownerId: { [Op.in]: ownerIds } }, attributes: ['id', 'ownerId'], raw: true })
  ])
  const outletCounts = countByTenant(
    await db.location.findAll({
      attributes: ['tenantId', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
      where: { tenantId: { [Op.in]: [...rows, ...owned].map((t) => t.id) } },
      group: ['tenantId'],
      raw: true
    })
  )
  const summaries = new Map((await summariesFor(rows)).map((t) => [t.id, t]))

  const items = shown.map(({ key, ownerId, ids }) => {
    const tenants = ids.map((id) => summaries.get(id)).filter(Boolean)
    const allIds = ownerId == null ? ids : owned.filter((t) => t.ownerId === ownerId).map((t) => t.id)
    return {
      key,
      owner: tenants[0]?.owner || null,
      tenantCount: allIds.length,
      outletCount: allIds.reduce((sum, id) => sum + (outletCounts.get(id) || 0), 0),
      tenants
    }
  })
  return res.status(200).json({ items, page, pageSize, total: groups.size, tenantTotal: matches.length })
}

// POST /platform/tenants/:id/demo  (DR-33, BR-ORG-008/012)
// { duration: '5d' | '14d' | '30d' | '60d' } — a new demo period from now
// (also lifts an expired demo at once); { duration: null } — end the demo,
// the tenant becomes a normal one. Audited; data is never touched.
async function setDemo(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Tenant not found' })

  const parsed = demoSettingSchema.safeParse(req.body || {})
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }
    })
  }

  try {
    const tenant = await db.sequelize.transaction(async (transaction) => {
      const row = await db.tenant.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
      if (!row) return null
      const previousState = { isDemo: row.isDemo === true, demoExpiresAt: row.demoExpiresAt || null }
      const { duration } = parsed.data
      row.isDemo = duration !== null
      row.demoExpiresAt = duration === null ? null : demoExpiresAtFor(duration)
      await row.save({ transaction })
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id },
        req,
        action: 'update',
        entity: 'tenant',
        entityId: row.id,
        description: duration === null ? `update: end demo of tenant ${row.code}` : `update: demo ${duration} for tenant ${row.code}`,
        tenantId: row.id,
        previousState,
        newState: { isDemo: row.isDemo, demoExpiresAt: row.demoExpiresAt },
        result: 'SUCCESS',
        source: 'platform-demo',
        transaction
      })
      return row
    })
    if (!tenant) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Tenant not found' })
    const [summary] = await summariesFor([tenant])
    return res.status(200).json({ success: true, tenant: summary })
  } catch (err) {
    console.error('[platform] set demo failed:', err)
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Internal Server Error' })
  }
}

const notFound = (res, message = 'Tenant not found') =>
  res.status(404).json({ success: false, code: 'NOT_FOUND', message })

const validationFailed = (res, error) =>
  res.status(400).json({
    success: false,
    code: 'VALIDATION_FAILED',
    message: 'Request validation failed',
    details: { issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }
  })

const internalError = (res, label, err) => {
  console.error(`[platform] ${label} failed:`, err)
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Internal Server Error' })
}

const reasonRefused = (res) => validationFailed(res, { issues: [{ path: ['reason'], message: REASON_MESSAGE }] })

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const AUDIT_RECENT = 10

// openingHours is [{ day, open, close, isOpen }] (provisioning writes the same
// hours for every day). The first open day stands for the outlet; null when
// the outlet never set hours, instead of inventing a schedule.
const outletHours = (openingHours) => {
  const days = Array.isArray(openingHours) ? openingHours : []
  const day = days.find((d) => d && d.isOpen !== false && HHMM.test(d.open) && HHMM.test(d.close))
  return day ? { openTime: day.open, closeTime: day.close } : { openTime: null, closeTime: null }
}

const toOutlet = (loc) => {
  const businessType = loc.businessType || 'fnb'
  const pinView = businessType === 'laundry' ? loc.laundrySettings : businessType === 'salon' ? loc.salonSettings : null
  return {
    id: loc.id,
    name: loc.name,
    businessType,
    // The Console knows active | suspended; any non-active store is shown as
    // not serving (suspended), never as active.
    status: loc.status === 'active' ? 'active' : 'suspended',
    address: loc.address || null,
    timezone: loc.timezone || 'Asia/Jakarta',
    ...outletHours(loc.openingHours),
    hasOwnerPin: pinView?.hasOwnerPin === true
  }
}

// GET /platform/tenants/:id  (VC-01 G5) — TenantDetail for the Console.
async function tenantDetailFor(id) {
  const tenant = await db.tenant.findByPk(id)
  if (!tenant) return null

  const [[summary], locations, memberships, audits] = await Promise.all([
    summariesFor([tenant]),
    db.location.findAll({ where: { tenantId: id }, order: [['id', 'ASC']] }),
    db.tenantMembership.findAll({ where: { tenantId: id }, order: [['id', 'ASC']], raw: true }),
    db.auditLog.findAll({
      where: { tenantId: id },
      attributes: ['id', 'createdAt', 'userName', 'userId', 'action', 'reason', 'result'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: AUDIT_RECENT,
      raw: true
    })
  ])

  const userIds = [...new Set(memberships.map((m) => m.userId))]
  const users = userIds.length
    ? await db.user.findAll({
        where: { id: { [Op.in]: userIds } },
        attributes: ['id', 'fullName', 'userName', 'phoneNumber', 'email'],
        raw: true
      })
    : []
  const usersById = new Map(users.map((u) => [Number(u.id), u]))

  const owners = []
  const members = []
  for (const m of memberships) {
    const u = usersById.get(Number(m.userId))
    if (!u) continue
    if (m.role === 'tenant_admin' && m.status === 'ACTIVE') {
      owners.push({
        id: u.id,
        fullName: u.fullName || u.userName,
        userName: u.userName,
        phone: u.phoneNumber || null,
        email: u.email || null,
        status: m.status
      })
    } else {
      members.push({ id: u.id, fullName: u.fullName || u.userName, userName: u.userName, role: m.role, status: m.status })
    }
  }
  // Primary owner first, as the Console marks it "(utama)".
  owners.sort((a, b) => (Number(b.id) === Number(tenant.ownerId)) - (Number(a.id) === Number(tenant.ownerId)))

  const main = locations[0]
  return {
    ...summary,
    city: main?.city || null,
    phone: main?.phoneNumber || null,
    owners,
    outlets: locations.map(toOutlet),
    members,
    recentAudit: audits.map((a) => ({
      id: a.id,
      at: a.createdAt,
      actor: a.userName || (a.userId != null ? `user#${a.userId}` : 'system'),
      action: a.action,
      reason: safeReason(a.action, a.reason),
      result: a.result || 'SUCCESS'
    }))
  }
}

async function getTenant(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  try {
    const detail = await tenantDetailFor(id)
    if (!detail) return notFound(res)
    return res.status(200).json(detail)
  } catch (err) {
    return internalError(res, 'get tenant', err)
  }
}

// PATCH /platform/tenants/:id  (CON-4) — { name?, city?, phone?, reason }.
// name edits tenant.name; city/phone edit the main outlet (lowest id).
// Every edit is audited (update_tenant, platform-console) with old/new values.
async function updateTenant(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = updateTenantSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)
  const data = parsed.data
  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      // CON-16: no key column changes here, so NO KEY UPDATE is enough. It still
      // serializes edits, but does not conflict with the KEY SHARE a tenantId
      // foreign key takes; FOR UPDATE deadlocked with reset-pin's audit row.
      const row = await db.tenant.findByPk(id, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE })
      if (!row) return { missing: true }
      const main = await db.location.findOne({
        where: { tenantId: id },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.NO_KEY_UPDATE
      })
      const previous = {}
      const next = {}
      if (data.name !== undefined && data.name !== row.name) {
        previous.name = row.name
        next.name = data.name
        row.name = data.name
      }
      if (main && data.city !== undefined && (main.city || null) !== data.city) {
        previous.city = main.city || null
        next.city = data.city
        main.city = data.city
      }
      if (main && data.phone !== undefined && (main.phoneNumber || null) !== data.phone) {
        previous.phone = main.phoneNumber || null
        next.phone = data.phone
        main.phoneNumber = data.phone
      }
      if (!Object.keys(next).length) return { unchanged: true }
      await row.save({ transaction })
      if (main && main.changed()) await main.save({ transaction })
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action: 'update_tenant',
        entity: 'tenant',
        entityId: row.id,
        description: `update_tenant: tenant ${row.code}`,
        tenantId: row.id,
        reason: data.reason,
        previousState: previous,
        newState: next,
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { row }
    })
    if (outcome.missing) return notFound(res)
    const detail = await tenantDetailFor(id)
    return res.status(200).json(detail)
  } catch (err) {
    return internalError(res, 'update tenant', err)
  }
}

// POST /platform/tenants/:id/outlets  (CON-5) — provisioning outlet shape +
// reason. businessType follows the tenant; owners (tenant_admin) see every
// outlet of their tenant through the tenant store roster, exactly like the
// first outlet created by provisioning.
async function createOutlet(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = createOutletSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)
  const { reason, ...outlet } = parsed.data
  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const tenant = await db.tenant.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
      if (!tenant) return { missing: true }
      if (tenant.status !== 'active') return { inactive: true }
      if (tenant.businessType === 'laundry' && !outlet.laundry) {
        return {
          invalid: { path: ['laundry'], message: 'laundry.serviceModel is required for laundry' }
        }
      }
      if (tenant.businessType === 'salon' && !outlet.salon) {
        return {
          invalid: { path: ['salon'], message: 'salon.salonProfile is required for salon' }
        }
      }
      const created = await createOutletForTenant({
        tenantId: tenant.id,
        businessType: tenant.businessType,
        outlet,
        transaction
      })
      await bindTenantOwners({ tenantId: tenant.id, storeId: created.id, transaction })
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action: 'create_outlet',
        entity: 'location',
        entityId: created.id,
        description: `create_outlet: outlet ${created.name} of tenant ${tenant.code}`,
        tenantId: tenant.id,
        storeId: created.id,
        previousState: null,
        newState: {
          name: created.name,
          businessType: created.businessType,
          address: created.address || null,
          timezone: created.timezone,
          openTime: outlet.openTime,
          closeTime: outlet.closeTime
        },
        reason,
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { created }
    })
    if (outcome.missing) return notFound(res)
    if (outcome.inactive) {
      return res.status(409).json({
        success: false,
        code: 'INVALID_STATE',
        message: 'Outlet hanya bisa ditambah saat usaha aktif'
      })
    }
    if (outcome.invalid) return validationFailed(res, { issues: [outcome.invalid] })
    return res.status(201).json(toOutlet(outcome.created))
  } catch (err) {
    return internalError(res, 'create outlet', err)
  }
}

// POST /platform/tenants/:id/owners  (CON-6) — add an owner: a new account
// with the same role/fields as the provisioning owner (home store = main
// outlet, or none while the tenant has no outlet yet), tenant_admin membership
// via createMembership, server-generated
// password returned once (no-store), max 5 ACTIVE owners, audit add_owner.
const MAX_ACTIVE_OWNERS = 5

async function addOwner(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = addOwnerSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)

  const fullName = parsed.data.fullName
  const userName = parsed.data.userName.toLowerCase()
  const phone = parsed.data.phone ? parsed.data.phone.trim() : null
  const email = parsed.data.email ? parsed.data.email.trim().toLowerCase() : null
  const reason = parsed.data.reason
  const password = generatePassword()

  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const tenant = await db.tenant.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
      if (!tenant) return { missing: 'Tenant not found' }
      if (tenant.status !== 'active') return { inactive: true }

      const activeOwners = await db.tenantMembership.count({
        where: { tenantId: id, role: 'tenant_admin', status: 'ACTIVE' },
        transaction
      })
      if (activeOwners >= MAX_ACTIVE_OWNERS) return { limit: true }

      const outlet = await db.location.findOne({
        where: { tenantId: id },
        attributes: ['id'],
        order: [['id', 'ASC']],
        transaction
      })
      // No outlet yet is fine; outlets that are all inactive are not.
      if (!outlet && (await db.location.count({ where: { tenantId: id }, transaction }))) return { inactive: true }

      if (await db.user.findOne({ where: { userName }, paranoid: false, transaction })) {
        return { usernameTaken: true }
      }
      if (email && (await db.user.findOne({ where: { email }, paranoid: false, transaction }))) {
        return { emailTaken: true }
      }

      const user = await db.user.create(
        {
          ...(await ownerAccountFields(outlet?.id, transaction)),
          fullName,
          userName,
          password,
          email,
          phoneNumber: phone,
          employeeID: generateEmployeeId(),
          status: 'active',
          // CON-2 (G7): the server-generated password must be changed.
          mustChangePassword: true
        },
        { transaction }
      )

      await createMembership({
        actor: {
          userId: req.user?.id,
          name: req.user?.userName ?? null,
          role: 'platform_admin',
          tenantId: req.authContext?.activeTenantId ?? null,
          storeId: req.authContext?.activeStoreId ?? null
        },
        targetUserId: user.id,
        tenantId: id,
        role: 'tenant_admin',
        reason,
        transaction
      })

      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action: 'add_owner',
        entity: 'user',
        entityId: user.id,
        description: `add_owner: owner ${user.userName} of tenant ${tenant.code}`,
        tenantId: id,
        storeId: outlet?.id ?? null,
        previousState: null,
        newState: {
          ownerId: user.id,
          fullName,
          userName,
          email,
          role: 'tenant_admin'
        },
        reason,
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })

      return { user: { id: user.id, fullName, userName, phone, email } }
    })

    if (outcome.missing) return notFound(res, outcome.missing)
    if (outcome.inactive) {
      return res.status(409).json({
        success: false,
        code: 'INVALID_STATE',
        message: 'Owner hanya bisa ditambah saat usaha aktif'
      })
    }
    if (outcome.limit) {
      return res.status(409).json({
        success: false,
        code: 'INVALID_STATE',
        message: 'Maksimal 5 owner aktif'
      })
    }
    if (outcome.usernameTaken) {
      return res.status(409).json({
        success: false,
        code: 'USERNAME_TAKEN',
        field: 'owner.userName',
        message: 'Username sudah dipakai'
      })
    }
    if (outcome.emailTaken) {
      return res.status(409).json({
        success: false,
        code: 'EMAIL_TAKEN',
        field: 'owner.email',
        message: 'Email sudah dipakai'
      })
    }

    res.set('Cache-Control', 'no-store')
    return res.status(201).json({
      owner: {
        id: outcome.user.id,
        fullName: outcome.user.fullName,
        userName: outcome.user.userName,
        phone: outcome.user.phone,
        email: outcome.user.email,
        status: 'ACTIVE'
      },
      credentials: { password }
    })
  } catch (err) {
    if (err?.name === 'SequelizeUniqueConstraintError') {
      const constraint = err.parent?.constraint || err.original?.constraint || ''
      if (/email/i.test(constraint)) {
        return res.status(409).json({
          success: false,
          code: 'EMAIL_TAKEN',
          field: 'owner.email',
          message: 'Email sudah dipakai'
        })
      }
      return res.status(409).json({
        success: false,
        code: 'USERNAME_TAKEN',
        field: 'owner.userName',
        message: 'Username sudah dipakai'
      })
    }
    return internalError(res, 'add owner', err)
  }
}

// Every account bound to the tenant: members plus accounts whose home store
// is one of its outlets (legacy store-bound staff).
const tenantUserIds = async (tenantId) => {
  const [members, storeIds] = await Promise.all([
    db.tenantMembership.findAll({ where: { tenantId }, attributes: ['userId'], raw: true }),
    db.location.findAll({ where: { tenantId }, attributes: ['id'], raw: true })
  ])
  const staff = storeIds.length
    ? await db.user.findAll({ where: { store: { [Op.in]: storeIds.map((s) => s.id) } }, attributes: ['id'], raw: true })
    : []
  return [...new Set([...members.map((m) => Number(m.userId)), ...staff.map((u) => Number(u.id))])]
}

// POST /platform/tenants/:id/suspend | /reactivate  (VC-01 G5) — { reason }.
// Only tenant.status changes: G-15 already refuses every login/request of a
// suspended tenant (the socket handshake too), and store rows are left alone
// so reactivating never revives a store that was closed on its own. Sockets
// already open are dropped after a suspend so no live store/kitchen event
// reaches the tenant; sessions stay, so a reactivation restores access.
const setTenantStatus = (target) => async (req, res) => {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = platformReasonSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)
  const action = target === 'suspended' ? 'suspend' : 'reactivate'

  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const row = await db.tenant.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
      if (!row) return { missing: true }
      if (row.status === target) return { sameState: true }
      const previous = row.status
      row.status = target
      await row.save({ transaction })
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action,
        entity: 'tenant',
        entityId: row.id,
        description: `${action}: tenant ${row.code}`,
        tenantId: row.id,
        reason: parsed.data.reason,
        previousState: { status: previous },
        newState: { status: target },
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { row }
    })
    if (outcome.missing) return notFound(res)
    if (outcome.sameState) {
      return res.status(409).json({
        success: false,
        code: 'INVALID_STATE',
        message: target === 'suspended' ? 'Tenant is already suspended' : 'Tenant is already active'
      })
    }
    if (target === 'suspended') {
      for (const userId of await tenantUserIds(id)) disconnectUser(userId)
    }
    const [summary] = await summariesFor([outcome.row])
    return res.status(200).json(summary)
  } catch (err) {
    return internalError(res, `${action} tenant`, err)
  }
}

// A platform account (global super_admin or ACTIVE platform_admin grant) is
// never reset from a tenant page, even when attached to one as owner.
const isPlatformAccount = async (user, transaction) => {
  if (user.roleType === 'super_admin' && user.store == null) return true
  if (!db.platformAdmin) return false
  const grant = await db.platformAdmin.findOne({ where: { userId: user.id, status: 'ACTIVE' }, attributes: ['id'], transaction })
  return grant != null
}

// Every account isPlatformAccount accepts.
const platformAccountIds = async () => {
  const [admins, grants] = await Promise.all([
    db.user.findAll({ where: { roleType: 'super_admin', store: null }, attributes: ['id'], paranoid: false, raw: true }),
    db.platformAdmin.findAll({ where: { status: 'ACTIVE' }, attributes: ['userId'], raw: true })
  ])
  return [...new Set([...admins.map((u) => Number(u.id)), ...grants.map((g) => Number(g.userId))])]
}

// The ACTIVE owner a credential action targets, with the locks it needs.
// Lock order follows utils/membershipLocks: membership set, then user row.
const lockTenantOwner = async (id, rawOwnerId, transaction) => {
  const tenant = await db.tenant.findByPk(id, { transaction })
  if (!tenant) return { missing: 'Tenant not found' }
  const ownerId = positiveInt(rawOwnerId !== undefined ? rawOwnerId : tenant.ownerId, null)
  if (!ownerId) return { missing: 'Owner not found' }
  const memberships = await lockUserMemberships(db, ownerId, transaction)
  const membership = memberships.get(id)
  if (!membership || membership.role !== 'tenant_admin' || membership.status !== 'ACTIVE') {
    return { missing: 'Owner not found' }
  }
  const otherTenantIds = [...memberships.values()]
    .filter((m) => Number(m.tenantId) !== id && m.status === 'ACTIVE')
    .map((m) => Number(m.tenantId))
  const user = await db.user.findByPk(ownerId, { transaction, lock: transaction.LOCK.UPDATE })
  if (!user) return { missing: 'Owner not found' }
  if (await isPlatformAccount(user, transaction)) return { forbidden: true }
  return { tenant, user, otherTenantIds }
}

// POST /platform/tenants/:id/owners/:ownerId/reset-password  (VC-01 G6)
// POST /platform/tenants/:id/owner/reset-password  (primary owner)
// { reason } → { password }. The server makes the password; it is returned
// once (no-store) and never stored or audited in clear. Every session of the
// owner is revoked in the same transaction, so the old password and any
// running login stop at once. The password belongs to the account, so an
// owner who is also a member of other tenants changes there too: those
// tenants are returned (otherTenantCount) and kept in the audit metadata.
async function resetOwnerPassword(req, res) {
  const parsed = credentialReasonSchema.safeParse(req.body || {})
  return changeOwnerPassword(req, res, parsed, {
    action: 'reset_password',
    password: generatePassword(),
    mustChangePassword: true,
    respond: ({ password, otherTenantCount }) => ({ password, otherTenantCount })
  })
}

// POST /platform/tenants/:id/owners/:ownerId/set-password  (CON-9B)
// { password, reason } → { ok, otherTenantCount }. For an owner who tells the
// admin which password they want. Same rules as a reset, but the password is
// never sent back.
async function setOwnerPassword(req, res) {
  const parsed = setOwnerPasswordSchema.safeParse(req.body || {})
  return changeOwnerPassword(req, res, parsed, {
    action: 'set_password',
    password: parsed.data?.password,
    mustChangePassword: false,
    respond: ({ otherTenantCount }) => ({ ok: true, otherTenantCount })
  })
}

async function changeOwnerPassword(req, res, parsed, { action, password, mustChangePassword = false, respond }) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  if (!parsed.success) return validationFailed(res, parsed.error)

  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const owner = await lockTenantOwner(id, req.params.ownerId, transaction)
      if (owner.missing || owner.forbidden) return owner
      const { tenant, user, otherTenantIds } = owner
      if (mentionsUserName(parsed.data.reason, user.userName)) return { reasonRefused: true }
      if (password.trim().toLowerCase() === String(user.userName).toLowerCase()) return { sameAsUserName: true }

      user.password = password
      user.mustChangePassword = Boolean(mustChangePassword)
      user.resetToken = null
      user.resetTokenExpires = null
      await user.save({ transaction })
      await closeOpenLinks(db, user.id, transaction)
      await revokeAllUserSessions(db, user.id, { transaction })
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action,
        entity: 'user',
        entityId: user.id,
        description: `${action}: owner ${user.userName} of tenant ${tenant.code}`,
        tenantId: tenant.id,
        reason: parsed.data.reason,
        metadata: { otherTenantIds },
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { userId: user.id, otherTenantCount: otherTenantIds.length }
    })
    if (outcome.missing) return notFound(res, outcome.missing)
    if (outcome.forbidden) {
      return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Platform accounts cannot be reset here' })
    }
    if (outcome.reasonRefused) return reasonRefused(res)
    if (outcome.sameAsUserName) {
      return res
        .status(400)
        .json({ success: false, code: 'VALIDATION_FAILED', message: 'Password tidak boleh sama dengan username' })
    }
    disconnectUser(outcome.userId)
    res.set('Cache-Control', 'no-store')
    return res.status(200).json(respond({ password, otherTenantCount: outcome.otherTenantCount }))
  } catch (err) {
    return internalError(res, `${action} for owner`, err)
  }
}

// POST /platform/tenants/:id/owners/:ownerId/password-link  (CON-9A)
// { reason } → { url, expiresAt, otherTenantCount }. The owner opens the link
// and chooses a password nobody else sees. The link works once, for 15
// minutes; a newer link or a reset closes it. Nothing about the account
// changes until the owner uses it.
async function createPasswordLink(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = credentialReasonSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)

  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const owner = await lockTenantOwner(id, req.params.ownerId, transaction)
      if (owner.missing || owner.forbidden) return owner
      const { tenant, user, otherTenantIds } = owner
      if (mentionsUserName(parsed.data.reason, user.userName)) return { reasonRefused: true }
      if (tenant.status !== 'active' || isDemoExpired(tenant)) return { inactive: true }

      const link = await issueLink(db, { userId: user.id, tenant, createdBy: req.user?.id ?? null, transaction })
      if (!link) return { inactive: true }
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action: 'password_link',
        entity: 'user',
        entityId: user.id,
        description: `password_link: owner ${user.userName} of tenant ${tenant.code}`,
        tenantId: tenant.id,
        reason: parsed.data.reason,
        metadata: { otherTenantIds, expiresAt: link.expiresAt },
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { link, otherTenantCount: otherTenantIds.length }
    })
    if (outcome.missing) return notFound(res, outcome.missing)
    if (outcome.forbidden) {
      return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Platform accounts cannot be reset here' })
    }
    if (outcome.reasonRefused) return reasonRefused(res)
    if (outcome.inactive) {
      return res.status(409).json({ success: false, code: 'INVALID_STATE', message: 'Tenant is not active' })
    }
    res.set('Cache-Control', 'no-store')
    return res.status(200).json({ ...outcome.link, otherTenantCount: outcome.otherTenantCount })
  } catch (err) {
    return internalError(res, 'create password link', err)
  }
}

// POST /platform/tenants/:id/owner/reset-pin  (CON-7) — { outletId, reason }.
// Laundry/salon outlets only: makes a new 6-digit owner PIN through the
// shared ownerPin service (bcrypt hash + cleared failure/lock counters). The
// PIN is returned once (no-store) and never stored or audited in clear.
const ownerPinServiceFor = (businessType) =>
  createOwnerPinService({
    settingsKey: businessType === 'laundry' ? 'laundrySettings' : 'salonSettings',
    makeError: (code, message, status, details) => Object.assign(new Error(message), { code, status, details })
  })

async function resetOwnerPin(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = resetPinSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)

  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const tenant = await db.tenant.findByPk(id, { transaction })
      if (!tenant) return { missing: 'Tenant not found' }
      const outlet = await db.location.findOne({
        where: { id: parsed.data.outletId, tenantId: id },
        transaction,
        lock: transaction.LOCK.UPDATE
      })
      if (!outlet) return { missing: 'Outlet not found' }
      const businessType = outlet.businessType
      if (businessType !== 'laundry' && businessType !== 'salon') return { invalidOutlet: true }

      const settingsKey = businessType === 'laundry' ? 'laundrySettings' : 'salonSettings'
      const hadPin = Boolean(outlet.getDataValue(settingsKey)?.ownerPinHash)
      const ownerPin = generatePin()
      await ownerPinServiceFor(businessType).setOwnerPin(outlet, ownerPin, req.user?.id ?? null, transaction)

      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action: 'reset_pin',
        entity: 'location',
        entityId: outlet.id,
        description: `reset_pin: outlet ${outlet.name} of tenant ${tenant.code}`,
        tenantId: tenant.id,
        storeId: outlet.id,
        reason: parsed.data.reason,
        previousState: { outletId: outlet.id, hasOwnerPin: hadPin },
        newState: { outletId: outlet.id, hasOwnerPin: true },
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { ownerPin }
    })
    if (outcome.missing) return notFound(res, outcome.missing)
    if (outcome.invalidOutlet) {
      return validationFailed(res, {
        issues: [{ path: ['outletId'], message: 'PIN owner hanya berlaku untuk outlet laundry/salon' }]
      })
    }
    res.set('Cache-Control', 'no-store')
    return res.status(200).json({ ownerPin: outcome.ownerPin })
  } catch (err) {
    return internalError(res, 'reset owner pin', err)
  }
}

// GET /platform/modules?businessType=  (ENT-1, DR-34) — the module catalogue
// of one vertical, so the Console never keeps its own copy.
// GET /platform/apps  (CON-1): the one source of the app links the console
// shows and sends to owners — the same link provisioning answers with.
function listApps(req, res) {
  const items = BUSINESS_TYPES.map((businessType) => ({
    businessType,
    appName: APP_NAME[businessType],
    url: appUrlFor(businessType)
  }))
  return res.status(200).json({ items })
}

async function moduleCatalog(req, res) {
  const businessType = typeof req.query.businessType === 'string' ? req.query.businessType : ''
  if (!BUSINESS_TYPES.includes(businessType)) {
    return validationFailed(res, {
      issues: [{ path: ['businessType'], message: `businessType must be one of ${BUSINESS_TYPES.join(', ')}` }]
    })
  }
  const { core, modules } = catalogFor(businessType)
  return res.status(200).json({
    businessType,
    defaultPlan: DEFAULT_PLAN,
    plans: PLANS.map((key) => ({ key, label: PLAN_LABELS[key] })),
    core,
    // Which API paths a module guards is the server's business.
    modules: modules.map(({ key, label, plans, menus, phase2 }) => ({ key, label, plans, menus, phase2 }))
  })
}

const modulesView = (tenant) => ({
  businessType: tenant.businessType || 'fnb',
  plan: tenant.plan || null,
  overrides: tenant.moduleOverrides || {},
  effective: effectiveModules(tenant)
})

// GET /platform/tenants/:id/modules  (ENT-1)
async function getTenantModules(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  try {
    const tenant = await db.tenant.findByPk(id)
    if (!tenant) return notFound(res)
    return res.status(200).json(modulesView(tenant))
  } catch (err) {
    return internalError(res, 'get tenant modules', err)
  }
}

// PUT /platform/tenants/:id/modules  (ENT-1, BR-ENT-003/007) —
// { plan, overrides, reason }: the full new setting. Audited with old/new;
// no data of a disabled module is touched (BR-ENT-005).
async function setTenantModules(req, res) {
  const id = positiveInt(req.params.id, null)
  if (!id) return notFound(res)
  const parsed = tenantModulesSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error)
  const { plan, overrides, reason } = parsed.data
  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      // NO KEY UPDATE for the same reason as updateTenant (CON-16).
      const tenant = await db.tenant.findByPk(id, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE })
      if (!tenant) return { missing: true }
      const issues = moduleOverrideIssues(tenant.businessType || 'fnb', overrides, ['overrides'])
      if (issues.length) return { issues }

      const before = modulesView(tenant)
      tenant.plan = plan
      tenant.moduleOverrides = normalizeOverrides(tenant.businessType, plan, overrides)
      const after = modulesView(tenant)
      if (before.plan === after.plan && isDeepStrictEqual(before.overrides, after.overrides)) return { tenant }

      await tenant.save({ transaction })
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        action: 'update_modules',
        entity: 'tenant',
        entityId: tenant.id,
        description: `update_modules: tenant ${tenant.code}`,
        tenantId: tenant.id,
        reason,
        previousState: before,
        newState: after,
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return { tenant }
    })
    if (outcome.missing) return notFound(res)
    if (outcome.issues) return validationFailed(res, { issues: outcome.issues })
    return res.status(200).json(modulesView(outcome.tenant))
  } catch (err) {
    return internalError(res, 'set tenant modules', err)
  }
}

// GET /platform/audit?tenantId=&search=&actor=&action=&by=&from=&to=&page=&pageSize=
// (VC-01 G4) — cross-tenant audit trail for the Console. Only rows attached
// to an existing tenant are returned; internal audit payloads never leave
// the server. Filters mirror the Console AuditPage contract.
const parseAuditDate = (value) => {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

async function listAudit(req, res) {
  const page = positiveInt(req.query.page, 1)
  const pageSize = Math.min(PAGE_SIZE_MAX, positiveInt(req.query.pageSize, PAGE_SIZE_DEFAULT))
  const where = {}

  const rawTenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : ''
  if (rawTenantId) {
    const tenantId = positiveInt(rawTenantId, null)
    if (!tenantId) {
      return validationFailed(res, {
        issues: [{ path: ['tenantId'], message: 'tenantId must be a positive integer' }]
      })
    }
    where.tenantId = tenantId
  }

  const rawActorId = typeof req.query.actorId === 'string' ? req.query.actorId.trim() : ''
  if (rawActorId) {
    const actorId = positiveInt(rawActorId, null)
    if (!actorId) {
      return validationFailed(res, {
        issues: [{ path: ['actorId'], message: 'actorId must be a positive integer' }]
      })
    }
    where.userId = actorId
  }

  const actor = typeof req.query.actor === 'string' ? req.query.actor.trim() : ''
  if (actor) where.userName = { [Op.iLike]: `%${actor}%` }

  // One search box: actor username, tenant name or tenant code. The Console
  // shows actors as "@name", so a leading @ is not part of the search.
  const search = typeof req.query.search === 'string' ? req.query.search.trim().replace(/^@+/, '') : ''
  if (search) {
    const like = { [Op.iLike]: `%${search.replace(/[\\%_]/g, '\\$&')}%` }
    where[Op.or] = [{ userName: like }, { '$tenant.name$': like }, { '$tenant.code$': like }]
  }

  const action = typeof req.query.action === 'string' ? req.query.action.trim() : ''
  if (action) where.action = action

  const { by } = req.query
  if (by && by !== 'platform' && by !== 'tenant') {
    return validationFailed(res, { issues: [{ path: ['by'], message: 'by must be platform or tenant' }] })
  }

  const from = parseAuditDate(req.query.from)
  const to = parseAuditDate(req.query.to)
  if (from === null || to === null) {
    return validationFailed(res, {
      issues: [
        ...(from === null ? [{ path: ['from'], message: 'from must be an ISO date' }] : []),
        ...(to === null ? [{ path: ['to'], message: 'to must be an ISO date' }] : [])
      ]
    })
  }
  if (from || to) {
    where.createdAt = {}
    if (from) where.createdAt[Op.gte] = from
    if (to) where.createdAt[Op.lte] = to
  }

  try {
    // by=platform: the Juragan Kasir team, from the Console or as one of its
    // accounts. by=tenant: everyone else.
    const teamIds = await platformAccountIds()
    const team = { [Op.or]: [{ source: { [Op.startsWith]: PLATFORM_SOURCE } }, { userId: teamIds }] }
    if (by === 'platform') where[Op.and] = [team]
    if (by === 'tenant') {
      where[Op.and] = [
        { source: { [Op.or]: [{ [Op.is]: null }, { [Op.notLike]: `${PLATFORM_SOURCE}%` }] } },
        { userId: { [Op.or]: [{ [Op.is]: null }, { [Op.notIn]: teamIds }] } }
      ]
    }

    const { rows, count } = await db.auditLog.findAndCountAll({
      where,
      include: [
        {
          model: db.tenant,
          as: 'tenant',
          attributes: ['id', 'code', 'name'],
          required: true
        }
      ],
      order: [
        ['createdAt', 'DESC'],
        ['id', 'DESC']
      ],
      limit: pageSize,
      offset: (page - 1) * pageSize
    })

    const userIds = rows.filter((row) => row.entity === 'user' && row.entityId && isPlatformAction(row)).map((row) => row.entityId)
    const users = userIds.length
      ? await db.user.findAll({ where: { id: userIds }, attributes: ['id', 'userName'], paranoid: false, raw: true })
      : []
    const userNames = new Map(users.map((u) => [Number(u.id), u.userName]))

    const items = rows.map((row) => {
      const audit = row.get({ plain: true })
      const tenant = audit.tenant
      const byPlatform = isPlatformAction(audit)
      return {
        id: audit.id,
        at: audit.createdAt,
        actor: audit.userName || (audit.userId != null ? `user#${audit.userId}` : 'system'),
        action: audit.action,
        reason: safeReason(audit.action, audit.reason),
        result: audit.result || 'SUCCESS',
        tenantId: tenant.id,
        tenantCode: tenant.code,
        tenantName: tenant.name,
        by: byPlatform || teamIds.includes(Number(audit.userId)) ? 'platform' : 'tenant',
        object: objectOf(audit, userNames),
        changes: byPlatform ? changesBetween(audit.oldValues, audit.newValues) : null
      }
    })

    return res.status(200).json({ items, page, pageSize, total: count })
  } catch (err) {
    return internalError(res, 'list platform audit', err)
  }
}

module.exports = {
  listApps,
  moduleCatalog,
  getTenantModules,
  setTenantModules,
  provisionTenant,
  availability,
  listTenants,
  listOwners,
  setDemo,
  getTenant,
  updateTenant,
  createOutlet,
  addOwner,
  suspendTenant: setTenantStatus('suspended'),
  reactivateTenant: setTenantStatus('active'),
  resetOwnerPassword,
  setOwnerPassword,
  createPasswordLink,
  resetOwnerPin,
  listAudit
}
