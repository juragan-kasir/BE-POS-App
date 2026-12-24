'use strict'

const { Op } = require('sequelize')
const db = require('../../../db/models')
const { bookingRoute, withStatus } = require('./http')
const { BookingError, publicTenant } = require('../../service/bookingContext')
const {
  ResourceInput,
  ResourcePatch,
  PackageInput,
  PackagePatch,
  CustomerInput,
  SettingsPatch
} = require('../../validation/bookingSchemas')
const { isGuestPhone } = require('../../../utils/memberIdentity')
const { idParam, notFound, toE164, localPhone, pgCode, pgConstraint } = require('./shared')

// What a booking business sets up before its first booking: resources with
// their weekly hours, packages, customers and the tenant settings.

const CUSTOMER_LIMIT = 100
const UNIQUE_VIOLATION = '23505'

// ---------- resources ----------

const withAvailability = {
  model: db.booking_resource_availability,
  as: 'availability',
  separate: true,
  order: [['dayOfWeek', 'ASC'], ['startTime', 'ASC']]
}

const publicResource = (r) => ({
  id: String(r.id),
  storeId: String(r.store),
  type: r.type,
  name: r.name,
  code: r.code,
  capacity: 1,
  color: r.color,
  active: r.active,
  bufferBeforeMin: r.bufferBeforeMin,
  bufferAfterMin: r.bufferAfterMin,
  userId: r.userId == null ? null : String(r.userId),
  availability: (r.availability || []).map((a) => ({
    dayOfWeek: a.dayOfWeek,
    startTime: String(a.startTime).slice(0, 5),
    endTime: String(a.endTime).slice(0, 5),
    available: a.available
  }))
})

const loadResource = async (id, transaction) =>
  publicResource(await db.booking_resource.findByPk(id, { include: withAvailability, transaction }))

/** A linked staff login must work at the resource's outlet. */
const staffOf = async (userId, storeId, transaction) => {
  if (userId == null) return null
  const user = await db.user.findOne({
    where: { id: idParam(userId, 'Staf tidak ditemukan'), store: storeId },
    attributes: ['id'],
    transaction
  })
  if (!user) throw notFound('Staf tidak ditemukan di outlet ini')
  return user.id
}

const replaceAvailability = async (resource, availability, transaction) => {
  await db.booking_resource_availability.destroy({ where: { resourceId: resource.id }, transaction })
  await db.booking_resource_availability.bulkCreate(
    availability.map((a) => ({ ...a, tenantId: resource.tenantId, resourceId: resource.id })),
    { transaction }
  )
}

const duplicateCode = (err) =>
  pgCode(err) === UNIQUE_VIOLATION && pgConstraint(err) === 'uq_booking_resource_store_code'
    ? new BookingError('DUPLICATE', 'Kode resource sudah dipakai di outlet ini', 409, { field: 'code' })
    : err

exports.listResources = bookingRoute({ perm: 'resource.read', store: true }, async ({ booking, store }) => {
  const rows = await db.booking_resource.findAll({
    where: { tenantId: booking.tenant.id, store: store.id },
    include: withAvailability,
    order: [['name', 'ASC'], ['id', 'ASC']]
  })
  return { data: rows.map(publicResource) }
})

exports.createResource = bookingRoute({ perm: 'resource.manage', store: true }, async ({ booking, store, user, body }) => {
  const { availability, userId, capacity: _one, ...input } = ResourceInput.parse(body)
  try {
    const created = await db.sequelize.transaction(async (t) => {
      const resource = await db.booking_resource.create(
        {
          ...input,
          tenantId: booking.tenant.id,
          store: store.id,
          userId: await staffOf(userId, store.id, t),
          createdBy: user.id
        },
        { transaction: t }
      )
      await replaceAvailability(resource, availability, t)
      return loadResource(resource.id, t)
    })
    return withStatus(201, created)
  } catch (err) {
    throw duplicateCode(err)
  }
})

exports.updateResource = bookingRoute({ perm: 'resource.manage' }, async ({ booking, user, body, params }) => {
  const { availability, userId, capacity: _one, ...input } = ResourcePatch.parse(body)
  // An absent `code` keeps the stored one; the schema turns it into null.
  if (body.code === undefined) delete input.code
  try {
    return await db.sequelize.transaction(async (t) => {
      const resource = await db.booking_resource.findOne({
        where: {
          id: idParam(params.id, 'Resource tidak ditemukan'),
          tenantId: booking.tenant.id,
          store: booking.stores.map((s) => s.id)
        },
        transaction: t,
        lock: t.LOCK.UPDATE
      })
      if (!resource) throw notFound('Resource tidak ditemukan')
      const patch = { ...input, modifiedBy: user.id }
      if (userId !== undefined) patch.userId = await staffOf(userId, resource.store, t)
      await resource.update(patch, { transaction: t })
      if (availability) await replaceAvailability(resource, availability, t)
      return loadResource(resource.id, t)
    })
  } catch (err) {
    throw duplicateCode(err)
  }
})

// ---------- packages ----------

const publicPackage = (p) => ({
  id: String(p.id),
  name: p.name,
  category: p.category,
  pricingMode: p.pricingMode,
  basePrice: p.basePrice,
  depositType: p.depositType,
  depositValue: p.depositValue,
  durationMin: p.durationMin,
  active: p.active,
  description: p.description
})

const assertDeposit = (p) => {
  if (p.depositType === 'percent' && p.depositValue > 100) {
    throw new BookingError('VALIDATION_FAILED', 'DP persen maksimal 100', 400, { field: 'depositValue' })
  }
}

exports.listPackages = bookingRoute({ perm: 'catalog.read' }, async ({ booking }) => {
  const rows = await db.booking_package.findAll({
    where: { tenantId: booking.tenant.id },
    order: [['name', 'ASC'], ['id', 'ASC']]
  })
  return { data: rows.map(publicPackage) }
})

exports.createPackage = bookingRoute({ perm: 'catalog.manage' }, async ({ booking, user, body }) => {
  const input = PackageInput.parse(body)
  assertDeposit(input)
  const row = await db.booking_package.create({ ...input, tenantId: booking.tenant.id, createdBy: user.id })
  return withStatus(201, publicPackage(row))
})

exports.updatePackage = bookingRoute({ perm: 'catalog.manage' }, async ({ booking, user, body, params }) => {
  const input = PackagePatch.parse(body)
  if (body.description === undefined) delete input.description
  return db.sequelize.transaction(async (t) => {
    const row = await db.booking_package.findOne({
      where: { id: idParam(params.id, 'Paket tidak ditemukan'), tenantId: booking.tenant.id },
      transaction: t,
      lock: t.LOCK.UPDATE
    })
    if (!row) throw notFound('Paket tidak ditemukan')
    row.set({ ...input, modifiedBy: user.id })
    assertDeposit(row)
    await row.save({ transaction: t })
    return publicPackage(row)
  })
})

// ---------- customers (the shared `member` table, one list per tenant) ----------

const publicCustomer = (m) => ({
  id: String(m.id),
  name: m.name,
  phone: isGuestPhone(m.phoneNumber) ? '' : localPhone(m.phoneNumber),
  email: m.email || null,
  notes: m.notes || null,
  address: m.address || null
})

exports.listCustomers = bookingRoute({ perm: 'member.read' }, async ({ booking, query }) => {
  const q = String(query.q || '').trim()
  const digits = q.replace(/\D/g, '').replace(/^(62|0)/, '')
  const where = { tenantId: booking.tenant.id }
  if (q) {
    where[Op.or] = [
      { name: { [Op.iLike]: `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` } },
      ...(digits.length >= 3 ? [{ phoneNumber: { [Op.like]: `%${digits}%` } }] : [])
    ]
  }
  const rows = await db.member.findAll({ where, order: [['name', 'ASC'], ['id', 'ASC']], limit: CUSTOMER_LIMIT })
  return { data: rows.map(publicCustomer) }
})

exports.createCustomer = bookingRoute({ perm: 'member.manage' }, async ({ booking, user, body }) => {
  const input = CustomerInput.parse(body)
  const phone = toE164(input.phone, 'phone')
  const home = booking.stores[0]
  if (!home) throw new BookingError('VALIDATION_FAILED', 'Buat outlet dulu sebelum menambah pelanggan', 400)
  try {
    const created = await db.sequelize.transaction(async (t) => {
      // One writer per tenant's customer list, so the tenant-wide phone check holds.
      await db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', {
        replacements: { key: `booking_customer:${booking.tenant.id}` },
        transaction: t
      })
      const clash = await db.member.findOne({
        where: { tenantId: booking.tenant.id, phoneNumber: phone },
        attributes: ['id'],
        transaction: t
      })
      if (clash) throw new BookingError('DUPLICATE', 'Nomor HP sudah terdaftar', 409, { field: 'phone' })
      return db.member.create(
        {
          store: home.id,
          name: input.name,
          phoneNumber: phone,
          email: input.email || null,
          notes: input.notes,
          address: input.address,
          status: 'active',
          createdBy: user.id
        },
        { transaction: t }
      )
    })
    return withStatus(201, publicCustomer(created))
  } catch (err) {
    if (pgCode(err) === UNIQUE_VIOLATION) {
      const field = ['name', 'email', 'phone'].find((f) => pgConstraint(err).toLowerCase().includes(f)) || 'name'
      const label = { name: 'Nama pelanggan', email: 'Email', phone: 'Nomor HP' }[field]
      throw new BookingError('DUPLICATE', `${label} sudah terdaftar di outlet ini`, 409, { field })
    }
    throw err
  }
})

// ---------- settings ----------

exports.updateSettings = bookingRoute({ perm: 'settings.manage' }, async ({ booking, body }) => {
  const patch = SettingsPatch.parse(body)
  return db.sequelize.transaction(async (t) => {
    const tenant = await db.tenant.findByPk(booking.tenant.id, { transaction: t, lock: t.LOCK.UPDATE })
    await tenant.update({ bookingSettings: { ...(tenant.bookingSettings || {}), ...patch } }, { transaction: t })
    return publicTenant(tenant)
  })
})
