'use strict'

// VC-01 G1: atomic tenant provisioning. One transaction creates the tenant,
// its first outlet when one is sent, the owner account, up to 4 extra owners (BR-PLT-013) and
// their tenant_admin memberships, writes audit rows and records the
// Idempotency-Key. Nothing is committed if
// any step fails, so a half-provisioned tenant never exists.
//
// Replay contract: a repeated Idempotency-Key with the same payload returns the
// created ids with `credentialsShown: true` and NO credentials (the password
// was shown exactly once); a different payload returns IDEMPOTENCY_MISMATCH.

const crypto = require('crypto')
const bcrypt = require('bcrypt')
const { Op } = require('sequelize')
const db = require('../../db/models')
const { recordAudit, ACTOR_TYPES } = require('../../utils/auditLog')
const { appUrlFor } = require('../../utils/appUrl')
const { demoExpiresAtFor } = require('../../utils/demoExpiry')
const { DEFAULT_PLAN, normalizeOverrides } = require('../../utils/moduleCatalog')
const { ownerAccountFields } = require('../../utils/ownerAccounts')
const { createMembership, createSystemMembership } = require('./membershipAssignmentService')
const { createOutletForTenant } = require('./outletProvisioning')

const PASSWORD_LENGTH = 12

// `actor.system`: the demo sign-up on the website, where no user acts.
const auditActor = (actor) =>
  actor.system
    ? { type: ACTOR_TYPES.SYSTEM, id: null, name: actor.name }
    : { type: 'USER', id: actor.userId, name: actor.name ?? null }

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

const normalizeOwner = (owner) => ({
  fullName: String(owner.fullName).trim(),
  userName: String(owner.userName).trim().toLowerCase(),
  phone: owner.phone ? String(owner.phone).trim() : null,
  email: owner.email ? String(owner.email).trim().toLowerCase() : null
})

function normalizePayload(input) {
  // DR-34: only present when sent, so a request without them hashes exactly
  // as before (stored Idempotency-Key replays stay valid).
  const plan = input.tenant.plan ? String(input.tenant.plan) : null
  const moduleOverrides = normalizeOverrides(input.businessType, plan ?? DEFAULT_PLAN, input.tenant.moduleOverrides)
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
        : {}),
      ...(plan ? { plan } : {}),
      ...(moduleOverrides ? { moduleOverrides } : {})
    },
    // Only present when sent, so older requests keep their hash.
    ...(input.outlet
      ? {
          outlet: {
            name: String(input.outlet.name).trim(),
            address: input.outlet.address ? String(input.outlet.address).trim() : null,
            timezone: String(input.outlet.timezone).trim(),
            openTime: String(input.outlet.openTime),
            closeTime: String(input.outlet.closeTime),
            laundry: input.outlet.laundry ? { serviceModel: String(input.outlet.laundry.serviceModel) } : null,
            salon: input.outlet.salon ? { salonProfile: String(input.outlet.salon.salonProfile) } : null
          }
        }
      : {}),
    owner: { ...normalizeOwner(input.owner), withOwnerPin: input.owner.withOwnerPin === true },
    // Only present when sent, for the same hash reason as plan above.
    ...(input.coOwners?.length ? { coOwners: input.coOwners.map(normalizeOwner) } : {})
  }
}

const presentOwner = (user) => ({ id: user.id, userName: user.userName, fullName: user.fullName })

function buildResponse(tenant, outlet, owner, businessType, credentials, coOwners = []) {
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
      plan: tenant.plan || null,
      modulesCustomized: tenant.moduleOverrides != null,
      outletCount: outlet ? 1 : 0,
      owner: { id: owner.id, fullName: owner.fullName, userName: owner.userName },
      createdAt: tenant.createdAt,
      lastActivityAt: null
    },
    outlet: outlet ? { id: outlet.id, name: outlet.name, businessType: outlet.businessType } : null,
    owner: presentOwner(owner),
    coOwners: coOwners.map(presentOwner),
    appUrl: appUrlFor(businessType)
  }
  if (credentials) {
    body.credentials = {
      password: credentials.password,
      ownerPin: credentials.ownerPin ?? null,
      coOwners: credentials.coOwners ?? []
    }
    body.credentialsShown = true
  }
  return body
}

async function presentReplay(row) {
  const tenant = await db.tenant.findByPk(row.tenantId)
  const outlet = row.outletId ? await db.location.findByPk(row.outletId) : null
  const owner = await db.user.findByPk(row.ownerId)
  if (!tenant || !owner || (row.outletId && !outlet)) {
    throw fail(409, 'IDEMPOTENCY_STALE', { message: 'Provision result no longer resolvable' })
  }
  // Accounts are inserted in username order, memberships in form order: sort by
  // membership to match the first response.
  const memberships = await db.tenantMembership.findAll({
    where: { tenantId: tenant.id, role: 'tenant_admin', userId: { [Op.ne]: owner.id } },
    attributes: ['userId'],
    order: [['id', 'ASC']]
  })
  const users = await db.user.findAll({ where: { id: memberships.map((m) => m.userId) } })
  const userById = new Map(users.map((u) => [Number(u.id), u]))
  const coOwners = memberships.map((m) => userById.get(Number(m.userId))).filter(Boolean)
  const body = buildResponse(tenant, outlet, owner, tenant.businessType, null, coOwners)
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

// Fails with the form field of the first owner whose username/email exists.
// Usernames are stored lowercase; paranoid: a deleted account keeps its name.
async function assertOwnersAvailable(owners, transaction) {
  for (const { account, field } of owners) {
    if (await db.user.findOne({ where: { userName: account.userName }, paranoid: false, transaction })) {
      throw fail(409, 'USERNAME_TAKEN', { field: `${field}.userName`, message: 'Username is already used' })
    }
    if (account.email && (await db.user.findOne({ where: { email: account.email }, paranoid: false, transaction }))) {
      throw fail(409, 'EMAIL_TAKEN', { field: `${field}.email`, message: 'Email is already used' })
    }
  }
}

function mapUniqueError(err, ownerField = 'owner') {
  const joined = uniqueTokens(err)
  if (joined.includes('tenant_code_key') || (joined.includes('tenant') && joined.includes('code'))) {
    return fail(409, 'TENANT_CODE_TAKEN', { field: 'tenant.code', message: 'Tenant code is already used' })
  }
  if (joined.includes('user_username_key') || joined.includes('username')) {
    return fail(409, 'USERNAME_TAKEN', { field: `${ownerField}.userName`, message: 'Username is already used' })
  }
  if (joined.includes('user_email_key') || joined.includes('email')) {
    return fail(409, 'EMAIL_TAKEN', { field: `${ownerField}.email`, message: 'Email is already used' })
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
  // Primary owner first; every owner gets an own password.
  const owners = [payload.owner, ...(payload.coOwners ?? [])].map((account, index) => ({
    account,
    field: index === 0 ? 'owner' : `coOwners.${index - 1}`,
    password: generatePassword()
  }))
  await assertOwnersAvailable(owners)

  const ownerPin = payload.owner.withOwnerPin ? generatePin() : null
  const pinHash = ownerPin ? await bcrypt.hash(ownerPin, 10) : null

  let created
  let insertingField = 'owner'
  try {
    created = await db.sequelize.transaction(async (t) => {
      // Re-check inside the transaction so a concurrent request cannot slip
      // two tenants/owners through the pre-check.
      if (await db.tenant.findOne({ where: { code: payload.tenant.code }, paranoid: false, transaction: t })) {
        throw fail(409, 'TENANT_CODE_TAKEN', { field: 'tenant.code', message: 'Tenant code is already used' })
      }
      await assertOwnersAvailable(owners, t)

      const tenant = await db.tenant.create(
        {
          code: payload.tenant.code,
          name: payload.tenant.name,
          status: 'active',
          businessType: payload.businessType,
          isDemo: payload.tenant.isDemo,
          demoExpiresAt: payload.tenant.demoDuration ? demoExpiresAtFor(payload.tenant.demoDuration) : null,
          // OQ-ENT-02: a new tenant starts on Menengah unless a plan was chosen.
          plan: payload.tenant.plan ?? DEFAULT_PLAN,
          moduleOverrides: payload.tenant.moduleOverrides ?? null,
          salonSettings:
            payload.businessType === 'salon' && payload.outlet
              ? { salonProfile: payload.outlet.salon.salonProfile }
              : null,
          ownerId: null
        },
        { transaction: t }
      )

      const outlet = payload.outlet
        ? await createOutletForTenant({
            tenantId: tenant.id,
            businessType: payload.businessType,
            outlet: payload.outlet,
            city: payload.tenant.city,
            phone: payload.tenant.phone,
            pinHash,
            transaction: t
          })
        : null

      const accountFields = await ownerAccountFields(outlet?.id, t)

      // Insert in username order: two requests naming the same people in a
      // different order then wait for each other instead of deadlocking.
      const users = new Map()
      for (const entry of [...owners].sort((a, b) => (a.account.userName < b.account.userName ? -1 : 1))) {
        insertingField = entry.field
        const user = await db.user.create(
          {
            ...accountFields,
            fullName: entry.account.fullName,
            userName: entry.account.userName,
            password: entry.password,
            email: entry.account.email,
            phoneNumber: entry.account.phone,
            employeeID: generateEmployeeId(),
            status: 'active',
            // CON-2 (G7): the server-generated first password must be changed.
            mustChangePassword: true
          },
          { transaction: t }
        )
        users.set(entry, user)
      }
      const [owner, ...coOwners] = owners.map((entry) => users.get(entry))

      await tenant.update({ ownerId: owner.id }, { transaction: t })

      for (const user of [owner, ...coOwners]) {
        if (actor.system) {
          await createSystemMembership({
            name: actor.name,
            userId: user.id,
            tenantId: tenant.id,
            role: 'tenant_admin',
            reason: 'provisioning',
            transaction: t
          })
          continue
        }
        await createMembership({
          actor,
          targetUserId: user.id,
          tenantId: tenant.id,
          role: 'tenant_admin',
          reason: 'provisioning',
          transaction: t
        })
      }

      await recordAudit({
        actor: auditActor(actor),
        req,
        action: 'create',
        entity: 'tenant',
        entityId: tenant.id,
        description: `create: provision tenant ${tenant.code}`,
        tenantId: tenant.id,
        storeId: outlet?.id ?? null,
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

      // Same action and shape as POST /platform/tenants/:id/owners.
      for (const user of coOwners) {
        await recordAudit({
          actor: auditActor(actor),
          req,
          action: 'add_owner',
          entity: 'user',
          entityId: user.id,
          description: `add_owner: owner ${user.userName} of tenant ${tenant.code}`,
          tenantId: tenant.id,
          storeId: outlet?.id ?? null,
          previousState: null,
          newState: { ownerId: user.id, fullName: user.fullName, userName: user.userName, email: user.email, role: 'tenant_admin' },
          reason: 'provisioning',
          result: 'SUCCESS',
          source: 'platform-provision',
          transaction: t
        })
      }

      await db.provisioningIdempotency.create(
        {
          idempotencyKey,
          requestHash,
          tenantId: tenant.id,
          outletId: outlet?.id ?? null,
          ownerId: owner.id
        },
        { transaction: t }
      )

      return { tenant, outlet, owner, coOwners }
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
    const mapped = mapUniqueError(err, insertingField)
    if (mapped) throw mapped
    throw err
  }

  return {
    status: 201,
    body: buildResponse(
      created.tenant,
      created.outlet,
      created.owner,
      payload.businessType,
      {
        password: owners[0].password,
        ownerPin,
        coOwners: owners.slice(1).map(({ account, password }) => ({ userName: account.userName, password }))
      },
      created.coOwners
    )
  }
}

module.exports = { provision, normalizePayload, buildResponse, generatePassword, generatePin, generateEmployeeId }
