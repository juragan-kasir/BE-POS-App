'use strict'

const { isDeepStrictEqual } = require('node:util')

// What the Console may see of an audit row. Platform actions are the team's
// own work, so their old and new values are shown. Tenant actions show only
// which record was touched: the values are the tenant's business data.
const PLATFORM_SOURCE = 'platform-'
const isPlatformAction = (audit) =>
  String(audit.source || '').startsWith(PLATFORM_SOURCE)

// Tenant records whose name is not a person.
const NAMED = new Set([
  'tenant',
  'location',
  'product',
  'product_bundle',
  'category',
  'ingredient',
  'ingredientCategory',
  'discount',
  'promo_campaign',
  'table',
  'role',
  'department',
  'position',
  'expense_category',
  'type_payment',
  'shift_template',
  'supplier_category',
  'member_tier',
  'tax_config'
])
const IDS = new Set(['id', 'tenantId', 'ownerId', 'outletId'])

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const flatten = (value, prefix = '', out = {}) => {
  for (const [key, item] of Object.entries(value || {})) {
    const path = prefix ? `${prefix}.${key}` : key
    if (isPlainObject(item)) flatten(item, path, out)
    else if (prefix || !IDS.has(key)) out[path] = item ?? null
  }
  return out
}

/** [{ field: 'plans.small.monthly', from, to }], only what changed. */
const changesBetween = (before, after) => {
  const from = flatten(before)
  const to = flatten(after)
  return [...new Set([...Object.keys(from), ...Object.keys(to)])]
    .map((field) => ({
      field,
      from: from[field] ?? null,
      to: to[field] ?? null
    }))
    .filter((change) => !isDeepStrictEqual(change.from, change.to))
}

const objectOf = (audit, userNames = new Map()) => {
  const values = { ...audit.oldValues, ...audit.newValues }
  let name = null
  if (audit.entity === 'user' && isPlatformAction(audit)) {
    name = userNames.get(Number(audit.entityId)) ?? values.userName ?? null
  } else if (NAMED.has(audit.entity) && typeof values.name === 'string') {
    name = values.name
  }
  return { type: audit.entity, id: audit.entityId ?? null, name }
}

module.exports = {
  PLATFORM_SOURCE,
  isPlatformAction,
  changesBetween,
  objectOf
}
