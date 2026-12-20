'use strict'

// VC-01 G1: atomic tenant provisioning. One transaction creates the tenant,
// its first outlet, the owner account and the owner's tenant_admin membership,
// writes an audit row and records the Idempotency-Key. Nothing is committed if
// any step fails, so a half-provisioned tenant never exists.
//
// Replay contract: a repeated Idempotency-Key with the same payload returns the
// created ids with `credentialsShown: true` and NO credentials (the password
// was shown exactly once); a different payload returns IDEMPOTENCY_MISMATCH.

const crypto = require('crypto')
const bcrypt = require('bcrypt')
const db = require('../../db/models')
const { recordAudit } = require('../../utils/auditLog')
const { normalizeLaundrySettings } = require('./laundryPricing')
const { appUrlFor } = require('../../utils/appUrl')
const { demoExpiresAtFor } = require('../../utils/demoExpiry')
const { createMembership } = require('./membershipAssignmentService')

const PASSWORD_LENGTH = 12
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const LAUNDRY_MODEL_MAP = { pickup: 'full', onsite: 'self' }

const fail = (status, code, extra = {}) => {
  const err = new Error(extra.message || code)
  err.status = status
  err.body = { success: false, code, ...extra }
  return err
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')

const generatePassword = () => crypto.randomBytes(18).toString('base64url').slice(0, PASSWORD_LENGTH)
const generatePin = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0')
const generateEmployeeId = () => `OWN${crypto.randomBytes(4).toString('hex')}`

function normalizePayload(input) {
  return {
    businessType: String(input.businessType),
    tenant: {
      code: String(input.tenant.code).trim().toLowerCase(),
      name: String(input.tenant.name).trim(),
      city: input.tenant.city ? String(input.tenant.city).trim() : null,
      phone: input.tenant.phone ? String(input.tenant.phone).trim() : null,
      isDemo: input.tenant.isDemo === true,
      // Only present when set, so a request without it hashes exactly as
      // before DR-33 (stored Idempotency-Key replays stay valid).
      ...(input.tenant.isDemo === true && input.tenant.demoDuration
        ? { demoDuration: String(input.tenant.demoDuration) }
        : {})
    },
    outlet: {
      name: String(input.outlet.name).trim(),
      address: input.outlet.address ? String(input.outlet.address).trim() : null,
      timezone: String(input.outlet.timezone).trim(),
      openTime: String(input.outlet.openTime),
      closeTime: String(input.outlet.closeTime),
      laundry: input.outlet.laundry ? { serviceModel: String(input.outlet.laundry.serviceModel) } : null,
      salon: input.outlet.salon ? { salonProfile: String(input.outlet.salon.salonProfile) } : null
    },
    owner: {
      fullName: String(input.owner.fullName).trim(),
      userName: String(input.owner.userName).trim().toLowerCase(),
      phone: input.owner.phone ? String(input.owner.phone).trim() : null,
      email: input.owner.email ? String(input.owner.email).trim().toLowerCase() : null,
      withOwnerPin: input.owner.withOwnerPin === true
    }
  }
}

function buildResponse(tenant, outlet, owner, businessType, credentials) {
  const body = {
    success: true,
    tenant: {
      id: tenant.id,
      code: tenant.code,
      name: tenant.name,
      businessType: tenant.businessType,
      status: tenant.status,
      isDemo: tenant.isDemo === true,
      demoExpiresAt: tenant.demoExpiresAt || null,
      outletCount: 1,
      owner: { id: owner.id, fullName: owner.fullName, userName: owner.userName },
      createdAt: tenant.createdAt,
      lastActivityAt: null
    },
    outlet: { id: outlet.id, name: outlet.name, businessType: outlet.businessType },
    owner: { id: owner.id, userName: owner.userName, fullName: owner.fullName },
    appUrl: appUrlFor(businessType)
  }
  if (credentials) {
    body.credentials = { password: credentials.password, ownerPin: credentials.ownerPin ?? null }
    body.credentialsShown = true
  }
  return body
}

async function presentReplay(row) {
  const tenant = await db.tenant.findByPk(row.tenantId)
  const outlet = await db.location.findByPk(row.outletId)
  const owner = await db.user.findByPk(row.ownerId)
  if (!tenant || !outlet || !owner) {
    throw fail(409, 'IDEMPOTENCY_STALE', { message: 'Provision result no longer resolvable' })
  }
  const body = buildResponse(tenant, outlet, owner, tenant.businessType, null)
  body.credentialsShown = true
  return body
}

const PROVISION_CONFLICT_CODES = new Set(['TENANT_CODE_TAKEN', 'USERNAME_TAKEN', 'EMAIL_TAKEN'])

function isUniqueViolation(err) {
  return (
    err?.name === 'SequelizeUniqueConstraintError' ||
    (Array.isArray(err?.errors) &&
      err.errors.some((e) => e?.type === 'unique violation' || e?.validatorKey === 'not_unique'))
  )
}

// Sequelize reports the offending column in err.errors[].path, but Postgres
// puts the index name (e.g. tenant_code_key) in err.parent.constraint while the
// path may be just 'code'. Collect both so the mapping no longer depends on the
// field path containing the table name.
function uniqueTokens(err) {
  const tokens = []
  const push = (v) => {
    if (v) tokens.push(String(v))
  }
  push(err?.parent?.constraint)
  push(err?.original?.constraint)
  push(err?.constraint)
  if (Array.isArray(err?.errors)) {
    for (const e of err.errors) {
      push(e?.path)
      push(e?.constraint)
    }
  }
  if (err?.fields && typeof err.fields === 'object') {
    for (const key of Object.keys(err.fields)) push(key)
  }
  return tokens.join(',').toLowerCase()
}

function mapUniqueError(err) {
  const joined = uniqueTokens(err)
  if (joined.includes('tenant_code_key') || (joined.includes('tenant') && joined.includes('code'))) {
    return fail(409, 'TENANT_CODE_TAKEN', { field: 'tenant.code', message: 'Tenant code is already used' })
  }
  if (joined.includes('user_username_key') || joined.includes('username')) {
    return fail(409, 'USERNAME_TAKEN', { field: 'owner.userName', message: 'Username is already used' })
  }
  if (joined.includes('user_email_key') || joined.includes('email')) {
    return fail(409, 'EMAIL_TAKEN', { field: 'owner.email', message: 'Email is already used' })
  }
  return null
}

async function provision({ req, actor, idempotencyKey, input }) {
  const payload = normalizePayload(input)
  const requestHash = sha256(JSON.stringify(payload))

  const existing = await db.provisioningIdempotency.findOne({ where: { idempotencyKey } })
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw fail(409, 'IDEMPOTENCY_MISMATCH', {
        message: 'Idempotency-Key was already used with a different payload'
      })
    }
    return { status: 200, body: await presentReplay(existing) }
  }

  // Fail fast on the two human-visible collisions before doing any work.
  if (await db.tenant.findOne({ where: { code: payload.tenant.code }, paranoid: false })) {
    throw fail(409, 'TENANT_CODE_TAKEN', { field: 'tenant.code', message: 'Tenant code is already used' })
  }
  if (await db.user.findOne({ where: { userName: payload.owner.userName }, paranoid: false })) {
    throw fail(409, 'USERNAME_TAKEN', { field: 'owner.userName', message: 'Username is already used' })
  }
  if (payload.owner.email) {
    if (await db.user.findOne({ where: { email: payload.owner.email }, paranoid: false })) {
      throw fail(409, 'EMAIL_TAKEN', { field: 'owner.email', message: 'Email is already used' })
    }
  }

  const password = generatePassword()
  const ownerPin = payload.owner.withOwnerPin ? generatePin() : null
  const pinHash = ownerPin ? await bcrypt.hash(ownerPin, 10) : null

  let created
  try {
    created = await db.sequelize.transaction(async (t) => {
      // Re-check inside the transaction so a concurrent request cannot slip
      // two tenants/owners through the pre-check.
      if (await db.tenant.findOne({ where: { code: payload.tenant.code }, paranoid: false, transaction: t })) {
        throw fail(409, 'TENANT_CODE_TAKEN', { field: 'tenant.code', message: 'Tenant code is already used' })
      }
      if (await db.user.findOne({ where: { userName: payload.owner.userName }, paranoid: false, transaction: t })) {
        throw fail(409, 'USERNAME_TAKEN', { field: 'owner.userName', message: 'Username is already used' })
      }

      const tenant = await db.tenant.create(
        {
          code: payload.tenant.code,
          name: payload.tenant.name,
          status: 'active',
          businessType: payload.businessType,
          isDemo: payload.tenant.isDemo,
          demoExpiresAt: payload.tenant.demoDuration ? demoExpiresAtFor(payload.tenant.demoDuration) : null,
          salonSettings:
            payload.businessType === 'salon'
              ? { salonProfile: payload.outlet.salon.salonProfile }
              : null,
          ownerId: null
        },
        { transaction: t }
      )

      const [{ id: rawStoreId }] = await db.sequelize.query(
        "SELECT nextval('location_id_seq') AS id",
        { type: db.Sequelize.QueryTypes.SELECT, transaction: t }
      )
      const storeId = Number(rawStoreId)

      const openingHours = DAYS.map((day) => ({
        day,
        open: payload.outlet.openTime,
        close: payload.outlet.closeTime,
        isOpen: true,
        is24Hours: false
      }))

      let laundrySettings = null
      let salonSettings = null
      if (payload.businessType === 'laundry') {
        const serviceModel = LAUNDRY_MODEL_MAP[payload.outlet.laundry.serviceModel] || payload.outlet.laundry.serviceModel
        laundrySettings = normalizeLaundrySettings({ serviceModel })
        if (pinHash) laundrySettings.ownerPinHash = pinHash
      }
      if (payload.businessType === 'salon') {
        salonSettings = { salonProfile: payload.outlet.salon.salonProfile }
        if (pinHash) salonSettings.ownerPinHash = pinHash
      }

      const outlet = await db.location.create(
        {
          id: storeId,
          store: storeId,
          tenantId: tenant.id,
          name: payload.outlet.name,
          address: payload.outlet.address,
          city: payload.tenant.city,
          phoneNumber: payload.tenant.phone,
          businessType: payload.businessType,
          timezone: payload.outlet.timezone,
          openingHours,
          status: 'active',
          laundrySettings,
          salonSettings
        },
        { transaction: t }
      )

      let roleId = null
      const superAdminRole = await db.role.findOne({
        where: { roleType: 'super_admin', store: null },
        attributes: ['id'],
        order: [['id', 'ASC']],
        transaction: t
      })
      if (superAdminRole) roleId = superAdminRole.id

      const owner = await db.user.create(
        {
          roleType: 'super_admin',
          roleId,
          userType: 'admin',
          fullName: payload.owner.fullName,
          userName: payload.owner.userName,
          password,
          email: payload.owner.email,
          phoneNumber: payload.owner.phone,
          employeeID: generateEmployeeId(),
          status: 'active',
          store: storeId
        },
        { transaction: t }
      )

      await tenant.update({ ownerId: owner.id }, { transaction: t })

      await createMembership({
        actor,
        targetUserId: owner.id,
        tenantId: tenant.id,
        role: 'tenant_admin',
        reason: 'provisioning',
        transaction: t
      })

      await recordAudit({
        actor: { type: 'USER', id: actor.userId, name: actor.name ?? null },
        req,
        action: 'create',
        entity: 'tenant',
        entityId: tenant.id,
        description: `create: provision tenant ${tenant.code}`,
        tenantId: tenant.id,
        storeId,
        previousState: null,
        newState: {
          code: tenant.code,
          name: tenant.name,
          businessType: tenant.businessType,
          status: tenant.status,
          isDemo: tenant.isDemo,
          demoExpiresAt: tenant.demoExpiresAt || null
        },
        result: 'SUCCESS',
        source: 'platform-provision',
        transaction: t
      })

      await db.provisioningIdempotency.create(
        {
          idempotencyKey,
          requestHash,
          tenantId: tenant.id,
          outletId: outlet.id,
          ownerId: owner.id
        },
        { transaction: t }
      )

      return { tenant, outlet, owner }
    })
  } catch (err) {
    // A concurrent request may have committed the same Idempotency-Key while
    // this one was still running. Any unique violation (or a conflict surfaced
    // by the in-transaction re-check) must first re-read the key so the loser
    // replays the winner's result instead of leaking a 500 or a false 409.
    const conflict = err?.status === 409 && PROVISION_CONFLICT_CODES.has(err?.body?.code)
    if (isUniqueViolation(err) || conflict) {
      const raced = await db.provisioningIdempotency.findOne({ where: { idempotencyKey } })
      if (raced) {
        if (raced.requestHash !== requestHash) {
          throw fail(409, 'IDEMPOTENCY_MISMATCH', {
            message: 'Idempotency-Key was already used with a different payload'
          })
        }
        return { status: 200, body: await presentReplay(raced) }
      }
    }
    if (err?.status) throw err
    const mapped = mapUniqueError(err)
    if (mapped) throw mapped
    throw err
  }

  return {
    status: 201,
    body: buildResponse(created.tenant, created.outlet, created.owner, payload.businessType, {
      password,
      ownerPin
    })
  }
}

module.exports = { provision, normalizePayload, buildResponse, generatePassword }
