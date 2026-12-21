'use strict'

// F-BUNDLE-1 — the one rule for which outlets a bundle belongs to, used by the
// owner's list, the by-id routes, the cashier grid, the QR menu and both
// checkouts. `product_bundle.store` (JSONB) holds one outlet id as a number or
// as text (what the app sends), a list of ids, or null = every outlet of the
// bundle's own tenant (`tenantId`), never of another business.

const { Op, literal } = require('sequelize')
const db = require('../../db/models')
const { storesTenantIds } = require('../../utils/tenantScope')

const namesOutlet = (id) => [
  { store: id },
  { store: String(id) },
  { store: { [Op.contains]: [id] } },
  { store: { [Op.contains]: [String(id)] } }
]

/** WHERE for the bundles of these outlets. No valid outlet = no bundle. */
const bundlesAtOutlets = async (storeIds) => {
  const ids = [...new Set([].concat(storeIds).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  if (ids.length === 0) return { id: -1 }
  const tenants = (await storesTenantIds(ids)).filter((t) => t != null)
  const ors = ids.flatMap(namesOutlet)
  if (tenants.length > 0) ors.push({ store: null, tenantId: tenants })
  // "Semua Toko" rows from before tenantId was kept for them name no owner:
  // they belong to the outlets that sell one of their products.
  ors.push({
    store: null,
    tenantId: null,
    [Op.and]: [
      literal(`EXISTS (SELECT 1 FROM "product_bundle_item" AS i JOIN "product_store" AS ps ON ps."product" = i."product"
        WHERE i."bundleId" = "product_bundle"."id" AND i."deletedAt" IS NULL AND ps."deletedAt" IS NULL AND ps."store" IN (${ids.join(', ')}))`)
    ]
  })
  return { [Op.or]: ors }
}

const isBundleAtOutlet = async (bundleId, storeId) =>
  (await db.product_bundle.count({ where: { id: bundleId, [Op.and]: [await bundlesAtOutlets(storeId)] } })) > 0

module.exports = { bundlesAtOutlets, isBundleAtOutlet }
