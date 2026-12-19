'use strict'

const { Op } = require('sequelize')
const db = require('../../db/models')
const { provisionTenantSchema, demoSettingSchema, BUSINESS_TYPES } = require('../validation/platformSchemas')
const { demoExpiresAtFor, isDemoExpired } = require('../../utils/demoExpiry')
const { recordAudit } = require('../../utils/auditLog')
const { normalizeTenantCode } = require('../service/tenantIdentity')
const { provision } = require('../service/tenantProvisioningService')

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
    // The platform gate already proved isPlatformAdmin; the membership service
    // only accepts platform_admin to introduce a previously unrelated owner.
    role: 'platform_admin',
    tenantId: req.authContext?.activeTenantId ?? null,
    storeId: req.authContext?.activeStoreId ?? null
  }

  try {
    const result = await provision({ req, actor, idempotencyKey, input: parsed.data })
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
      outletCount: outletCounts.get(t.id) || 0,
      ownerCount: ownerCounts.get(t.id) || 0,
      owner: owner ? { id: owner.id, fullName: owner.fullName, userName: owner.userName } : null,
      createdAt: t.createdAt,
      lastActivityAt: lastActivity.get(t.id) || null
    }
  })
}

async function listTenants(req, res) {
  const page = positiveInt(req.query.page, 1)
  const pageSize = Math.min(PAGE_SIZE_MAX, positiveInt(req.query.pageSize, PAGE_SIZE_DEFAULT))

  const where = {}
  const status = typeof req.query.status === 'string' ? req.query.status : ''
  if (status === 'active' || status === 'suspended') where.status = status
  const businessType = typeof req.query.businessType === 'string' ? req.query.businessType : ''
  if (BUSINESS_TYPES.includes(businessType)) where.businessType = businessType
  const isDemo = parseIsDemo(req.query.isDemo)
  if (isDemo !== undefined) where.isDemo = isDemo

  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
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

  const { rows, count } = await db.tenant.findAndCountAll({
    where,
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit: pageSize,
    offset: (page - 1) * pageSize
  })

  const items = await summariesFor(rows)
  return res.status(200).json({ items, page, pageSize, total: count })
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

module.exports = { provisionTenant, availability, listTenants, setDemo }
