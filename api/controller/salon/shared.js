'use strict'

const { Op } = require('sequelize')
const db = require('../../../db/models')
const { SalonError, resolveSalonStore } = require('../../service/salonContext')

// Small helpers shared by the /salon/* controllers.

const SALON_SERVICE = 'salon_service'
const SALON_RETAIL = 'salon_retail'
const SALON_PRODUCT_TYPES = [SALON_SERVICE, SALON_RETAIL]

/** Route id → positive integer, or NOT_FOUND (ids are strings in the contract). */
const idParam = (value, message = 'Data tidak ditemukan') => {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n <= 0) throw new SalonError('NOT_FOUND', message, 404)
  return n
}

const notFound = (message) => new SalonError('NOT_FOUND', message, 404)

/** HH:mm from a Postgres TIME ('09:00:00'). */
const hhmm = (value) => (value ? String(value).slice(0, 5) : value)

/** Case-insensitive equality on a column. */
const iEquals = (column, value) =>
  db.sequelize.where(db.sequelize.fn('lower', db.sequelize.col(column)), String(value).trim().toLowerCase())

/** Every outlet id of the tenant (not only the actor's). */
const tenantStoreIds = async (tenantId, transaction) => {
  const rows = await db.location.findAll({ where: { tenantId }, attributes: ['id'], transaction })
  return rows.map((r) => r.id)
}

/**
 * The outlet a request may optionally address: `?store=` when given (must be
 * the actor's), else the actor's only outlet, else null (owner of several
 * outlets without a choice, or no outlet yet).
 */
const optionalStore = (salon, requested) => {
  if (requested !== undefined && requested !== null && requested !== '') return resolveSalonStore(salon, requested)
  return salon.stores.length === 1 ? salon.stores[0] : null
}

/** Ensure a category is assigned to each given outlet (idempotent). */
const linkCategoryStores = async (categoryId, storeIds, transaction, createdBy) => {
  const ids = (storeIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  if (ids.length === 0) return
  const existing = await db.category_store.findAll({
    where: { category: categoryId, store: { [Op.in]: ids } },
    attributes: ['store'],
    raw: true,
    transaction,
    // Soft-deleted rows still hold the (category, store) unique key.
    paranoid: false
  })
  const have = new Set(existing.map((r) => Number(r.store)))
  const toAdd = ids.filter((id) => !have.has(id))
  if (toAdd.length === 0) return
  await db.category_store.bulkCreate(
    toAdd.map((store) => ({
      category: categoryId,
      store,
      ...(createdBy == null ? {} : { createdBy })
    })),
    { transaction }
  )
}

/** Category row for a name inside the tenant, created on first use. */
const categoryFor = async (tenantId, name, userId, transaction) => {
  const existing = await db.category.findOne({
    where: { tenantId, [Op.and]: [iEquals('name', name)] },
    transaction
  })
  const category =
    existing ||
    (await db.category.create(
      { name: String(name).trim(), tenantId, status: 'active', createdBy: userId == null ? null : String(userId) },
      { transaction }
    ))
  // E-29: a salon category must belong to the tenant's outlets, not float as
  // an "unassigned" row. category_store is the category's tenant boundary
  // (its hooks adopt category.tenantId) and the assignment a store-confined
  // role needs to see the category in its own list.
  await linkCategoryStores(category.id, await tenantStoreIds(tenantId, transaction), transaction, userId)
  return category
}

module.exports = {
  SALON_SERVICE,
  SALON_RETAIL,
  SALON_PRODUCT_TYPES,
  idParam,
  notFound,
  hhmm,
  iEquals,
  tenantStoreIds,
  optionalStore,
  categoryFor
}
