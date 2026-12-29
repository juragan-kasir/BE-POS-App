const db = require('../../db/models')
const { isBadReference, badReference } = require('../../utils/badReference')
const { outletHasModule } = require('../../utils/moduleGate')
const { bundlesAtOutlets } = require('../service/bundleScope')
const { applyStoreInventoryModes } = require('../service/recipeModeService')
const { recipeAvailability } = require('../service/recipeAvailabilityService')
const { findScopedNameConflict } = require('../service/scopedNameConflict')
const {
  usesOwnStock,
  isInventoryItemMode,
  assertModeSelectable,
  InventoryLinkError,
  inventoryLinkErrorBody,
  parseInventoryLinks,
  validateInventoryLinks,
  storedInventoryLinks,
  saveInventoryLinks,
  describeInventoryLinks
} = require('../service/inventoryLinkService')
const Product = db.product
const Category = db.category
const StockHistory = db.stock_history
const excelJS = require('exceljs')
const fs = require('fs')
const { Op } = require('sequelize')
const {
  uploadToCloudinary,
  deleteFromCloudinary
} = require('../../utils/cloudinaryStorage')
const { createNotification } = require('../../utils/createNotification')
const { createAudit } = require('../../utils/auditLog')
const { enrichAuditFields } = require('../../utils/auditFields')
const {
  downloadProductTemplate,
  parseProductTemplate
} = require('../../utils/excelTemplate')
const { isSuperAdmin, storesInCallerTenant, callerStoreIds } = require('../../utils/tenantScope')
const {
  SkuTakenError,
  skuTakenBody,
  normalizeSku,
  assertSkuFree,
  generateSku,
  isSkuUniqueViolation
} = require('../service/productSku')
const { assertSellableProductAssignment } = require('../validation/schemas')
// W3-1 (DR-11): shared authoritative outlet-price resolution (checkout +
// display use one rule).
const { getEffectivePriceMap, normalizePriceTiers } = require('../../utils/outletPricing')
const { normalizeServiceConfig, validateServiceConfig } = require('../service/laundryPricing')
const simpleImport = require('../service/simpleProductImport')

const normalizeStores = (stores) => {
  if (!Array.isArray(stores)) return []
  return stores.flatMap((s) => {
    if (s == null) return []
    return typeof s === 'object' ? [s.id] : [s]
  })
}

const parseJSON = (val, fallback = null) => {
  if (val == null || val === '') return fallback
  if (typeof val !== 'string') return val
  try {
    return JSON.parse(val)
  } catch {
    return fallback
  }
}

// ponytail: multi-image support — uploads all `images` files (multer.fields) and a
// legacy single `image` file. Returns uploaded URLs + the legacy primary URL.
const uploadProductFiles = async (req) => {
  const multiFiles = req.files?.images || []
  const legacyFile = req.files?.image?.[0] || req.file || null
  const urls = []
  if (multiFiles.length > 0) {
    for (const f of multiFiles) {
      try {
        urls.push(await uploadToCloudinary(f.path, 'pos-app-products'))
      } catch (err) {
        console.warn(
          'Image upload skipped (Cloudinary not configured):',
          err.message
        )
      }
    }
  }
  let primaryUrl = null
  if (legacyFile && multiFiles.length === 0) {
    try {
      primaryUrl = await uploadToCloudinary(legacyFile.path, 'pos-app-products')
    } catch (err) {
      console.warn(
        'Image upload skipped (Cloudinary not configured):',
        err.message
      )
    }
  }
  return { urls, primaryUrl }
}

// Resolves the ordered gallery from an `imageOrder` manifest:
// plain strings = retained/existing URLs, "file:N" = N-th newly uploaded file.
const resolveImageGallery = (rawOrder, uploadedUrls) => {
  if (!Array.isArray(rawOrder)) return []
  return rawOrder
    .map((item) => {
      if (typeof item !== 'string') return null
      if (item.startsWith('file:')) {
        const idx = Number(item.slice(5))
        return Number.isInteger(idx) ? uploadedUrls[idx] : null
      }
      return item || null
    })
    .filter((u) => typeof u === 'string' && u.length > 0)
}

let _productStoreExists = null
let _categoryStoreExists = null
const hasProductStoreTable = async () => {
  if (_productStoreExists !== null) return _productStoreExists
  try {
    await db.sequelize.query('SELECT 1 FROM product_store LIMIT 1')
    _productStoreExists = true
  } catch {
    _productStoreExists = false
  }
  return _productStoreExists
}
const hasCategoryStoreTable = async () => {
  if (_categoryStoreExists !== null) return _categoryStoreExists
  try {
    await db.sequelize.query('SELECT 1 FROM category_store LIMIT 1')
    _categoryStoreExists = true
  } catch {
    _categoryStoreExists = false
  }
  return _categoryStoreExists
}

// W3-1: the tenant a set of outlets belongs to. null for no outlets or
// tenant-less outlets. Cross-tenant sets were already refused by
// assertProductStoresAssignable; refused here too (defense in depth).
const resolveStoresTenant = async (storeIds, transaction) => {
  const ids = (storeIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  if (ids.length === 0) return null
  const result = await db.product_store.assertTenantConsistentAssignment({
    product: null,
    storeIds: ids,
    options: { transaction }
  })
  if (!result.ok) {
    const e = new Error(result.message)
    e.statusCode = 400
    e.code = result.code
    throw e
  }
  return result.tenantId ?? null
}

// Import SKU lookups for a scoped caller: the tenants of its outlets (plus the
// tenant-less rows when one of its outlets has no tenant). {} = global caller.
const importSkuTenantWhere = async (scopeIds) => {
  if (scopeIds === null) return {}
  const outlets = await db.location.findAll({
    where: { id: scopeIds.map(Number) },
    attributes: ['tenantId'],
    paranoid: false
  })
  const tenantIds = [...new Set(outlets.map((l) => l.tenantId).filter((v) => v != null))]
  const anyTenantless = outlets.some((l) => l.tenantId == null)
  const clauses = []
  if (tenantIds.length > 0) clauses.push({ tenantId: tenantIds })
  if (anyTenantless || tenantIds.length === 0) clauses.push({ tenantId: null })
  return { [Op.or]: clauses }
}

// A product that gains outlets later (tenantId still NULL) takes their tenant.
const adoptStoresTenant = async (productId, storeIds, transaction) => {
  const tenantId = await resolveStoresTenant(storeIds, transaction)
  if (tenantId == null) return
  await Product.update(
    { tenantId },
    { where: { id: productId, tenantId: null }, transaction, hooks: false }
  )
}

const syncProductStores = async (productId, storeIds, transaction) => {
  if (!(await hasProductStoreTable())) return
  const existing = await db.product_store.findAll({
    where: { product: productId },
    attributes: ['store'],
    raw: true,
    transaction
  })
  const existingIds = existing.map((r) => r.store)
  const toAdd = storeIds.filter((id) => !existingIds.includes(id))
  const toRemove = existingIds.filter((id) => !storeIds.includes(id))

  if (toAdd.length > 0) {
    await db.product_store.bulkCreate(
      toAdd.map((storeId) => ({ product: productId, store: storeId })),
      { transaction }
    )
  }
  if (toRemove.length > 0) {
    await db.product_store.destroy({
      where: { product: productId, store: { [Op.in]: toRemove } },
      transaction
    })
  }
}

// product_store IS the product's tenant boundary. The persisted
// location.tenantId values decide it — never a caller-supplied store id, and
// never a caller-supplied "this is global" claim. Rejects a write that would
// make a product's assignment set straddle two tenants, mix a still-tenantless
// migration-state store with an owned one, or reference a store that does not
// exist, BEFORE any row is written so the caller gets a deterministic 400
// instead of a hook-thrown 500.
const assertProductStoresAssignable = async (
  productId,
  storeIds,
  transaction
) => {
  if (!(await hasProductStoreTable())) return null
  if (!storeIds.length) return null
  const result = await db.product_store.assertTenantConsistentAssignment({
    product: productId,
    storeIds,
    options: { transaction }
  })
  if (result.ok) return null
  return result
}

const getProductStoreSubQuery = (storeIds) => {
  const ids = (Array.isArray(storeIds) ? storeIds : [storeIds])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
  if (ids.length === 0) return db.sequelize.literal('1 = 0')
  return db.sequelize.literal(
    `EXISTS (SELECT 1 FROM product_store WHERE product = "product".id AND store IN (${ids.join(',')}) AND "deletedAt" IS NULL)`
  )
}

const getUnassignedProductSubQuery = () => {
  return db.sequelize.literal(
    `NOT EXISTS (SELECT 1 FROM product_store WHERE product = "product".id AND "deletedAt" IS NULL)`
  )
}

// product has no store column of its own — ownership is many-to-many via
// the product_store junction table. Reuses this file's own existing
// subquery helpers so a single product-by-id fetch matches the SAME
// convention getAllProductInTable's list view already uses: a non-super-
// admin sees a product if it's assigned to their store OR not assigned to
// any store at all. (An earlier version of this fix used an inner-join
// include that excluded unassigned products, matching getAllProduct's
// stricter convention instead — that broke real, currently-passing tests:
// editing a product's stock is a normal admin action performed on products
// that were never assigned a product_store row in the first place, which
// getAllProductInTable's looser convention already accounted for and
// getAllProduct's didn't. Verified against product-edit-stock-flow.test.js
// before landing this version.) Only scoped when the junction table
// actually exists, matching this file's existing graceful-degrade.
const findProductInScope = async (req, id, options = {}) => {
  const scopeIds = Array.isArray(req.storeIds) && req.storeIds.length > 0
    ? req.storeIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : (isSuperAdmin(req) ? [] : [Number(req.user?.store)].filter((n) => Number.isFinite(n)))
  if (scopeIds.length === 0 && isSuperAdmin(req)) {
    return Product.findByPk(id, options)
  }
  if (!(await hasProductStoreTable())) {
    return Product.findByPk(id, options)
  }
  return Product.findOne({
    ...options,
    where: {
      ...(options.where || {}),
      id,
      [Op.or]: [
        getProductStoreSubQuery(scopeIds.length > 0 ? scopeIds : -1),
        getUnassignedProductSubQuery()
      ]
    }
  })
}

// BRD BR-05/FR-09: portions each recipe product can make at the caller's
// outlet, its limiting ingredients, and the use per portion of every
// ingredient — so the cashier can also subtract what is already in the cart
// (FR-11: menus sharing an ingredient draw on one balance). Products that
// are 'stocked', or have no active recipe here, are not listed.
exports.getRecipeAvailability = async (req, res) => {
  const store = req.storeId
  if (store == null) {
    return res.status(400).json({ success: false, message: 'store is required' })
  }
  try {
    const { products, ingredients } = await recipeAvailability(Number(store))
    return res.status(200).json({
      success: true,
      message: 'Success',
      data: {
        store: Number(store),
        products: [...products].map(([productId, row]) => ({ productId, ...row })),
        ingredients: [...ingredients.values()]
      }
    })
  } catch (error) {
    console.error('Error =>', error)
    return res.status(500).json({ success: false, message: 'Internal server error' })
  }
}

exports.getProductByLocationSuperAdmin = async (req, res) => {
  const store = req.storeId
  const { search } = req.query
  // This is the cashier product-search endpoint — hit on every store
  // switch and every search keystroke, and previously ran a fully
  // unbounded query (no limit at all). 200 is generous enough that a
  // typical catalog's active-product count still comes back in one page
  // with no behavior change for existing (unpaginated) frontend callers,
  // while capping the worst case for a large catalog instead of shipping
  // every active product's full row + joins on every keystroke. Callers
  // that want to page through more can pass page/limit explicitly.
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 1), 500)
  const page = Math.max(parseInt(req.query.page) || 1, 1)
  const offset = (page - 1) * limit

  try {
    const whereCondition = { status: 'active' }

    if (store) {
      const storeId = Number(store)
      if (!isNaN(storeId) && (await hasProductStoreTable())) {
        whereCondition[Op.or] = [
          getProductStoreSubQuery(storeId),
          getUnassignedProductSubQuery()
        ]
      }
    }

    if (search) {
      const searchOr = [
        { nameProduct: { [Op.iLike]: `%${search}%` } },
        { sku: { [Op.iLike]: `%${search}%` } },
        { barcode: { [Op.iLike]: `%${search}%` } }
      ]
      if (whereCondition[Op.or]) {
        whereCondition[Op.and] = [{ [Op.or]: searchOr }]
      } else {
        whereCondition[Op.or] = searchOr
      }
    }

    const includes = [
      {
        model: Category,
        as: 'categoryData',
        where: { status: 'active' },
        attributes: ['value', 'name', 'status']
      }
    ]
    if (store) {
      const storeId = Number(store)
      if (!isNaN(storeId)) {
        includes.push({
          model: db.product_store_stock,
          as: 'storeStocks',
          where: { store: storeId },
          required: false,
          attributes: ['store', 'stock']
        })
      }
    }
    // Fetch one extra row to know whether there's another page, without
    // paying for a separate COUNT(*) query on this hot, keystroke-driven
    // path.
    const rows = await Product.findAll({
      where: whereCondition,
      include: includes,
      order: [['id', 'ASC']],
      limit: limit + 1,
      offset
    })
    const hasMore = rows.length > limit
    const pageRows = rows.slice(0, limit)
    // PGA-17: report each product's mode at this outlet, so the cashier
    // treats a 'stocked' product with a recipe here as a recipe product.
    await applyStoreInventoryModes(pageRows, store != null ? Number(store) : null)
    // W3-4 K1 (DR-11): expose the outlet-authoritative catalog price with the
    // same batched W3-1 rule as checkout (outlet row wins, otherwise base
    // price), resolved for the returned page only. Raw `price` is unchanged;
    // null when no valid store is pinned.
    const effectivePriceById =
      store && !isNaN(Number(store))
        ? await getEffectivePriceMap(pageRows, Number(store))
        : new Map()
    const getAllProduct = pageRows.map((items) => {
      const getData = {
        ...items.dataValues,
        // DR-14 (BA 027): an outlet view shows the outlet stock (0 without a
        // row); only the unscoped view shows the derived global total.
        stock: store ? (items.storeStocks?.[0]?.stock ?? 0) : items.stock,
        effectivePrice: effectivePriceById.get(String(items.id)) ?? null
      }
      delete getData.storeStocks
      return getData
    })

    let bundles = []
    if (store) {
      const storeId = Number(store)
      // DR-34: no bundles in the cashier grid while the Promo module is off.
      if (!isNaN(storeId) && (await outletHasModule(db, storeId, 'promo'))) {
        // ponytail: validFrom/validUntil opsional — null berarti selalu berlaku;
        const now = new Date()
        const activeBundles = await db.product_bundle.findAll({
          where: {
            status: 'active',
            isAvailable: true,
            validFrom: { [Op.or]: [{ [Op.is]: null }, { [Op.lte]: now }] },
            validUntil: { [Op.or]: [{ [Op.is]: null }, { [Op.gte]: now }] },
            [Op.and]: [await bundlesAtOutlets(storeId)]
          },
          include: [
            {
              model: db.product_bundle_item,
              as: 'items',
              include: [
                {
                  model: db.product,
                  as: 'productData',
                  attributes: ['id', 'nameProduct', 'sku']
                }
              ]
            }
          ]
        })
        bundles = activeBundles.map((b) => ({
          id: b.id,
          name: b.name,
          sku: b.sku,
          description: b.description,
          bundlePrice: b.bundlePrice,
          originalPrice: b.originalPrice,
          discountAmount: b.discountAmount,
          discountPercentage: b.discountPercentage,
          minQuantity: b.minQuantity,
          maxQuantity: b.maxQuantity,
          isAvailable: b.isAvailable,
          items: (b.items || []).map((item) => ({
            id: item.id,
            productId: item.product,
            nameProduct: item.productData?.nameProduct,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            isOptional: item.isOptional
          }))
        }))
      }
    }

    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({
      success: true,
      message: 'Success',
      data: getAllProduct?.length > 0 ? getAllProduct : [],
      bundles,
      pagination: { page, limit, hasMore }
    })
  } catch (error) {
    console.error('Error =>', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

// Get All In Cashier List
exports.getAllProduct = async (req, res) => {
  const { nameProduct, category } = req.query

  try {
    const store = req.storeId
    const scopeIds = Array.isArray(req.storeIds) && req.storeIds.length > 0
      ? req.storeIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : (store ? [Number(store)] : [])
    const filters = {}

    if (nameProduct) {
      filters.nameProduct = {
        [Op.iLike]: `${nameProduct}%`
      }
    }

    if (Number(category)) {
      filters.category = Number(category)
    }

    if (req.query.status && req.query.status !== 'all') {
      filters.status = req.query.status
    } else if (!req.query.status) {
      filters.status = 'active'
    }

    const includeOpts = [
      { model: Category, as: 'categoryData', attributes: ['value', 'name'] }
    ]

    if (scopeIds.length > 0 && (await hasProductStoreTable())) {
      filters[Op.and] = [getProductStoreSubQuery(scopeIds)]
    }

    if (store) {
      includeOpts.push({
        model: db.product_store_stock,
        as: 'storeStocks',
        where: { store: Number(store) },
        required: false,
        attributes: ['store', 'stock']
      })
    }

    const getAllProduct = await Product.findAll({
      where: filters,
      include: includeOpts
    })

    // W3-1 (DR-11): expose the effective catalog price with the SAME
    // resolution rule as checkout (outlet row wins, otherwise base price),
    // batched in a single query. Raw `price` stays backward-compatible.
    const effectivePriceById = store
      ? await getEffectivePriceMap(getAllProduct, Number(store))
      : new Map()

    const resolvedCategories = getAllProduct.map((items) => ({
      ...items.dataValues,
      // DR-14 (BA 027): an outlet view shows the outlet stock (0 without a
      // row); only the unscoped view shows the derived global total.
      stock: store ? (items.storeStocks?.[0]?.stock ?? 0) : items.stock,
      effectivePrice: effectivePriceById.get(String(items.id)) ?? null,
      nameCategory: items.categoryData
        ? items.categoryData.value || items.categoryData.name
        : null
    }))

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: resolvedCategories.length > 0 ? resolvedCategories : []
    })
  } catch (error) {
    console.error('Error =>', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

// Get All In Table
exports.getAllProductInTable = async (req, res) => {
  const {
    page = 1,
    pageSize = req.query.limit || 10,
    status = 'all',
    search,
    category,
    sort
  } = req.query

  try {
    const offset = (page - 1) * pageSize
    const store = req.storeId

    let statusCondition = {}
    if (status && status !== 'all') {
      statusCondition = { status }
    }

    const whereCondition = {
      ...statusCondition
    }

    if (store) {
      const storeId = Number(store)
      if (!isNaN(storeId) && (await hasProductStoreTable())) {
        whereCondition[Op.or] = [
          getProductStoreSubQuery(storeId),
          getUnassignedProductSubQuery()
        ]
      }
    }

    if (search) {
      whereCondition[Op.and] = [
        ...(whereCondition[Op.and] || []),
        {
          [Op.or]: [
            { nameProduct: { [Op.iLike]: `%${search}%` } },
            { sku: { [Op.iLike]: `%${search}%` } },
            { barcode: { [Op.iLike]: `%${search}%` } }
          ]
        }
      ]
    }

    // Get paginated products
    const includeOpts = [
      {
        model: Category,
        as: 'categoryData',
        attributes: ['name'],
        ...(category ? { where: { name: { [Op.iLike]: category } } } : {})
      }
    ]
    if (store) {
      includeOpts.push({
        model: db.product_store_stock,
        as: 'storeStocks',
        where: { store: Number(store) },
        required: false,
        attributes: ['store', 'stock']
      })
    }

    let order = [['createdAt', 'DESC']]
    if (sort === 'price-asc') order = [['price', 'ASC']]
    else if (sort === 'price-desc') order = [['price', 'DESC']]
    else if (sort === 'stock-asc') order = [['stock', 'ASC']]

    const getAllProduct = await Product.findAll({
      where: whereCondition,
      limit: parseInt(pageSize),
      offset: parseInt(offset),
      include: includeOpts,
      order
    })

    await enrichAuditFields(db, getAllProduct)

    // Resolve store IDs to names via junction table
    const productIds = getAllProduct.map((p) => p.id)
    const storeRows =
      productIds.length > 0 && (await hasProductStoreTable())
        ? await db.product_store.findAll({
            where: { product: { [Op.in]: productIds } },
            attributes: ['product', 'store'],
            raw: true
          })
        : []
    const storeIdSet = [...new Set(storeRows.map((r) => r.store))]
    const locationMap = {}
    if (storeIdSet.length > 0) {
      const locations = await db.location.findAll({
        where: { id: storeIdSet },
        attributes: ['id', 'name']
      })
      locations.forEach((l) => {
        locationMap[l.id] = l.name
      })
    }
    const productStoreMap = {}
    storeRows.forEach((r) => {
      if (!productStoreMap[r.product]) productStoreMap[r.product] = []
      productStoreMap[r.product].push(r.store)
    })

    const resolvedCategories = getAllProduct.map((items) => ({
      ...items.dataValues,
      // DR-14 (BA 027): an outlet view shows the outlet stock (0 without a
      // row); only the unscoped view shows the derived global total.
      stock: store ? (items.storeStocks?.[0]?.stock ?? 0) : items.stock,
      nameCategory: items.categoryData ? items.categoryData.name : null,
      storeList: (productStoreMap[items.id] || []).map((id) => ({
        id,
        name: locationMap[id] || null
      }))
    }))

    // Get total count for pagination
    const countIncludeOpts = category
      ? [
          {
            model: Category,
            as: 'categoryData',
            where: { name: { [Op.iLike]: category } },
            required: true
          }
        ]
      : []
    const totalProducts = await Product.count({
      where: whereCondition,
      ...(countIncludeOpts.length
        ? { include: countIncludeOpts, distinct: true }
        : {})
    })

    // Calculate stats (based on store filter only, not status filter)
    const useStoreFilter = store && (await hasProductStoreTable())
    const statsWhere = useStoreFilter
      ? {
          [Op.or]: [
            getProductStoreSubQuery(Number(store)),
            getUnassignedProductSubQuery()
          ]
        }
      : {}
    const [totalCount, activeCount, inactiveCount, draftCount] =
      await Promise.all([
        Product.count({ where: statsWhere }),
        Product.count({ where: { ...statsWhere, status: 'active' } }),
        Product.count({ where: { ...statsWhere, status: 'inactive' } }),
        Product.count({ where: { ...statsWhere, status: 'draft' } })
      ])

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: resolvedCategories.length > 0 ? resolvedCategories : [],
      pagination: {
        currentPage: parseInt(page),
        pageSize: parseInt(pageSize),
        totalItems: totalProducts,
        totalPages: Math.ceil(totalProducts / pageSize)
      },
      stats: {
        total: totalCount,
        active: activeCount,
        nonActive: inactiveCount,
        draft: draftCount
      }
    })
  } catch (error) {
    console.error('Error =>', error)
    return res.status(500).json({
      success: false,
      message: 'Internal Server Error'
    })
  }
}

// Function Post Add Form Product
// Inventory links name outlets; a tenant admin may link only their own.
// A client owner (store-bound super_admin) may link any outlet of its own
// tenant; only a store-less vendor account is unrestricted.
const scopedInventoryLinks = async (req, links) => {
  if (!links) return links
  if (!(await storesInCallerTenant(req, links.map((l) => l.store)))) {
    throw new InventoryLinkError('Anda hanya dapat menautkan item persediaan toko Anda sendiri', { statusCode: 403 })
  }
  return links
}

exports.postAddProduct = async (req, res) => {
  const {
    nameProduct,
    category,
    status,
    description,
    price,
    costPrice,
    stock,
    minStock,
    unit,
    baseUnit,
    conversionFactor,
    point,
    barcode,
    sku,
    brand,
    hasModifiers,
    modifiers,
    isOption,
    options,
    isAvailable,
    createdBy,
    image,
    imageOrder,
    stores,
    supplier,
    tax,
    priceTiers,
    currencyId,
    currencyCode,
    tipeProduk,
    serviceConfig,
    inventoryMode,
    inventoryLinks,
    allowDecimalQty,
    redeemPoints,
    estimationTime
  } = req.body

  const normalizeStatus = (val) => {
    if (typeof val === 'boolean') return val ? 'active' : 'inactive'
    if (val === 'active' || val === 'inactive' || val === 'draft') return val
    return 'active'
  }
  const toIntOrNull = (val) => {
    if (val === '' || val === null || val === undefined) return null
    const n = Number(val)
    return Number.isNaN(n) ? null : n
  }

  try {
    let parsedStores = []
    if (stores) {
      try {
        const raw = typeof stores === 'string' ? JSON.parse(stores) : stores
        parsedStores = normalizeStores(Array.isArray(raw) ? raw : [raw])
      } catch {
        parsedStores = []
      }
    }

    const existingProduct = await findScopedNameConflict({
      model: Product,
      nameField: 'nameProduct',
      name: nameProduct,
      linkModel: db.product_store,
      linkField: 'product',
      storeIds: parsedStores
    })

    if (existingProduct) {
      return res.status(409).json({
        success: false,
        code: 'NAME_TAKEN',
        field: 'nameProduct',
        message: 'Product with this name already exists.'
      })
    }

    if (!nameProduct && status !== 'draft') {
      return res.status(400).json({
        success: false,
        message: 'nameProduct is required'
      })
    }

    const { urls: uploadedUrls, primaryUrl } = await uploadProductFiles(req)
    const rawOrder = parseJSON(imageOrder)
    let gallery = []
    if (Array.isArray(rawOrder) && rawOrder.length > 0) {
      gallery = resolveImageGallery(rawOrder, uploadedUrls)
    } else if (uploadedUrls.length > 0) {
      gallery = uploadedUrls
    } else if (primaryUrl) {
      gallery = [primaryUrl]
    } else if (typeof image === 'string' && image) {
      gallery = [image]
    }
    const imageUrl = gallery[0] || primaryUrl || null

    // BA finding #2 (Waroeng Bakso dummy, 2026-10-17): an initial stock with
    // no store assignment has nowhere to live — with per-outlet stock
    // authoritative (DR-14, BA gap 027) every outlet reads its
    // product_store_stock row (0 without one), so the outlet list showed 0
    // and the sale was refused while the edit form still showed the number.
    // Reject it with a clear message instead of stranding the stock. Products
    // that don't use their own stock (make_to_order, inventory_item) are
    // exempt.
    const initialStockValue = Number(stock) || 0
    const usesProductStock = usesOwnStock(inventoryMode)
    if (parsedStores.length === 0 && initialStockValue > 0 && usesProductStock) {
      return res.status(400).json({
        success: false,
        code: 'STOCK_REQUIRES_STORE',
        field: 'stock',
        message:
          'Stok awal hanya bisa disimpan ke toko tertentu. Pilih minimal satu toko, atau kosongkan stok.'
      })
    }
    // T-9 / W3-y: a store-less product is a platform row shown on every
    // outlet; only an unrestricted (store-less) account may create one, so for
    // a tenant account an omitted `stores` counts as an empty assignment.
    const unrestrictedCaller = (await callerStoreIds(req)) === null
    const assignmentDecision = assertSellableProductAssignment({
      assignmentProvided: (stores !== undefined && stores !== null) || !unrestrictedCaller,
      storeIds: parsedStores,
      status: normalizeStatus(status),
      isAvailable
    })
    if (!assignmentDecision.ok) {
      return res.status(400).json({
        success: false,
        code: assignmentDecision.code,
        field: assignmentDecision.field,
        message: assignmentDecision.message
      })
    }
    // HIGH-7 / PGA-02: every submitted store must be an outlet of the
    // caller's tenant — all of them for a multi-outlet owner, only its own
    // for a single-store admin. Only a store-less vendor account is global.
    if (parsedStores.length > 0 && !(await storesInCallerTenant(req, parsedStores))) {
      return res.status(403).json({
        success: false,
        message: 'Anda hanya dapat menambahkan produk ke toko Anda sendiri'
      })
    }

    let parsedPriceTiers = []
    if (priceTiers) {
      try {
        parsedPriceTiers =
          normalizePriceTiers(typeof priceTiers === 'string' ? JSON.parse(priceTiers) : priceTiers)
      } catch {
        parsedPriceTiers = []
      }
    }
    let normalizedCategory = toIntOrNull(category)
    if (normalizedCategory === null && status !== 'draft') {
      return res.status(400).json({
        success: false,
        message: 'category is required and must be a valid ID'
      })
    }
    // ponytail: draft uses first active category as fallback
    if (normalizedCategory === null && status === 'draft') {
      const fallback = await Category.findOne({
        where: { status: 'active' },
        order: [['id', 'ASC']]
      })
      normalizedCategory = fallback ? fallback.id : null
    }
    const normalizedSupplier = toIntOrNull(supplier)
    // Resolve tax ID to full JSON object (tax column is JSONB)
    let normalizedTax = null
    const taxId = toIntOrNull(tax)
    if (taxId !== null) {
      // IDOR fix: was findByPk(taxId) with no store filter — a store A
      // admin could reference a store B tax config by id and have its
      // name/rate embedded into their own product, disclosing another
      // tenant's tax configuration and letting them apply a rate not
      // intended for their store. Mirrors taxConfig.js's own getById
      // convention: store: null is a global/default tax config visible
      // to everyone, a real store value is scoped to that store only.
      const taxScopeStore = req.storeId || req.user?.store
      const taxConfig = await db.taxConfig.findOne({
        where: {
          id: taxId,
          ...(req.user?.roleType !== 'super_admin' && taxScopeStore
            ? { [Op.or]: [{ store: taxScopeStore }, { store: null }] }
            : {})
        }
      })
      if (taxConfig) {
        normalizedTax = JSON.stringify({
          id: taxConfig.id,
          name: taxConfig.name,
          rate: taxConfig.rate
        })
      }
    }

    const normalizedServiceConfig = normalizeServiceConfig(serviceConfig)
    if (tipeProduk === 'laundry_service') {
      const serviceCheck = validateServiceConfig(normalizedServiceConfig)
      if (!serviceCheck.ok) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_SERVICE_CONFIG',
          field: 'serviceConfig',
          message: serviceCheck.message
        })
      }
    }

    const createAssignmentError = await assertProductStoresAssignable(
      null,
      parsedStores
    )
    if (createAssignmentError) {
      return res.status(400).json({
        success: false,
        code: createAssignmentError.code,
        field: 'stores',
        message: createAssignmentError.message
      })
    }

    // BRD phase 4F: 'hybrid' can no longer be chosen for a new product.
    assertModeSelectable(inventoryMode)

    // BRD BR-02/FR-06: a finished good linked to an inventory item takes
    // its stock, cost and minimum from the item — none are stored on the
    // product. The links are checked before anything is written.
    const linksInventoryItem = isInventoryItemMode(inventoryMode)
    const validatedLinks = linksInventoryItem
      ? await validateInventoryLinks({
          links: (await scopedInventoryLinks(req, parseInventoryLinks(inventoryLinks))) || [],
          stores: parsedStores
        })
      : null

    const productTenantId = await resolveStoresTenant(parsedStores)
    // A typed SKU is kept; an empty one becomes PRD-xxxxx after the insert.
    const manualSku = normalizeSku(sku)
    if (manualSku) await assertSkuFree(manualSku, productTenantId)
    const postData = await Product.create({
      tenantId: productTenantId,
      sku: manualSku || null,
      nameProduct: nameProduct || null,
      category: normalizedCategory,
      description,
      price: price || 0,
      costPrice: costPrice || 0,
      stock: linksInventoryItem ? 0 : stock || 0,
      minStock: linksInventoryItem ? 0 : minStock || 0,
      unit,
      baseUnit: baseUnit || unit || 'pcs',
      conversionFactor:
        conversionFactor != null ? parseFloat(conversionFactor) : 1,
      point: point || 0,
      redeemPoints: redeemPoints || 0,
      barcode: barcode || null,
      brand: brand || null,
      hasModifiers,
      modifiers: hasModifiers
        ? typeof modifiers === 'string'
          ? JSON.parse(modifiers)
          : modifiers
        : [],
      isOption,
      options: isOption
        ? typeof options === 'string'
          ? JSON.parse(options)
          : options
        : [],
      isAvailable,
      status: normalizeStatus(status),
      createdBy,
      tipeProduk,
      serviceConfig: normalizedServiceConfig,
      inventoryMode,
      allowDecimalQty: allowDecimalQty === true,
      image: imageUrl || image,
      images: gallery,
      supplier: normalizedSupplier,
      tax: normalizedTax,
      priceTiers: parsedPriceTiers,
      currencyId: currencyId || null,
      currencyCode: currencyCode || null,
      // BA finding #3: the recipe (composition) is owned by the BOM. A new
      // product has none until its BOM is saved (bom.js refreshProductCosting).
      composition: [],
      estimationTime: estimationTime || 0
    })

    if (!manualSku) {
      const autoSku = await generateSku(postData.id, productTenantId)
      await Product.update({ sku: autoSku }, { where: { id: postData.id } })
      postData.sku = autoSku
    }

    // Sync junction table
    if (parsedStores.length > 0) {
      await syncProductStores(postData.id, parsedStores)
    }

    if (validatedLinks) {
      try {
        await db.sequelize.transaction((t) => saveInventoryLinks(postData.id, validatedLinks, t))
      } catch (linkError) {
        // Never leave a linked product without its links: it could not be sold.
        await db.product_store.destroy({ where: { product: postData.id } })
        await postData.destroy({ force: true })
        throw linkError
      }
    }

    const initialStock = linksInventoryItem ? 0 : Number(stock) || 0
    if (parsedStores.length > 0) {
      const perStore = Math.floor(initialStock / parsedStores.length)
      const remainder = initialStock - perStore * parsedStores.length
      for (let i = 0; i < parsedStores.length; i++) {
        const s = i === 0 ? perStore + remainder : perStore
        await db.product_store_stock.create({
          product: postData.id,
          store: parsedStores[i],
          stock: s,
          updatedAt: new Date()
        })
      }
    }
    if (initialStock > 0) {
      await StockHistory.create({
        product: postData.id,
        referenceType: 'adjustment',
        quantityBefore: 0,
        quantityChange: initialStock,
        quantityAfter: initialStock,
        unit: unit || 'pcs',
        notes: 'Initial stock',
        createdBy
      })
    }

    createNotification({
      type: 'product_created',
      store: parsedStores?.[0] || req.user?.store,
      referenceId: postData.id,
      referenceType: 'product',
      params: [nameProduct],
      createdBy: req.user?.fullName || 'System'
    }).catch(console.error)
    createAudit(
      req,
      'create',
      'product',
      postData.id,
      `Created product: ${postData.nameProduct}`
    )

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: postData
    })
  } catch (error) {
    if (isBadReference(error)) return badReference(res)
    if (error instanceof InventoryLinkError) {
      return res.status(error.statusCode).json(inventoryLinkErrorBody(error))
    }
    if (error instanceof SkuTakenError) return res.status(409).json(skuTakenBody(error))
    if (isSkuUniqueViolation(error)) {
      return res.status(409).json(skuTakenBody({ message: 'SKU sudah dipakai produk lain' }))
    }
    console.error('Error =>', error)
    return res.status(500).json({
      success: false,
      message: 'Internal Server Error'
    })
  }
}

// Render Edit Form Product
exports.editProductByLocationAndId = async (req, res) => {
  const {
    id,
    nameProduct,
    category,
    status,
    description,
    price,
    costPrice,
    stock,
    minStock,
    unit,
    baseUnit,
    conversionFactor,
    point,
    barcode,
    sku,
    brand,
    hasModifiers,
    modifiers,
    isOption,
    options,
    isAvailable,
    image: _newImage,
    imageOrder,
    stores,
    supplier,
    tax,
    priceTiers,
    currencyId,
    currencyCode,
    tipeProduk,
    serviceConfig,
    inventoryMode,
    inventoryLinks,
    allowDecimalQty,
    redeemPoints,
    estimationTime
  } = req.body

  const normalizeStatus = (val) => {
    if (typeof val === 'boolean') return val ? 'active' : 'inactive'
    if (val === 'active' || val === 'inactive' || val === 'draft') return val
    return 'active'
  }
  const toIntOrNull = (val) => {
    if (val === '' || val === null || val === undefined) return null
    const n = Number(val)
    return Number.isNaN(n) ? null : n
  }

  // ponytail: modifiedBy TIDAK terisi dari reqBody & hook beforeBulkUpdate
  // terbukti tidak jalan untuk Model.update — set eksplisit dari JWT (trusted).
  const actorId = toIntOrNull(req.user?.id ?? req.body.modifiedBy)
  const normalizedServiceConfig = normalizeServiceConfig(serviceConfig)
  if (tipeProduk === 'laundry_service') {
    const serviceCheck = validateServiceConfig(normalizedServiceConfig)
    if (!serviceCheck.ok) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_SERVICE_CONFIG',
        field: 'serviceConfig',
        message: serviceCheck.message
      })
    }
  }

  try {
    // IDOR fix: was findOne({where:{id}}) with no ownership check — any
    // admin could edit any store's product (cost price, stock, etc.).
    const getAllProductByIdAndLocation = await findProductInScope(req, id)

    if (!getAllProductByIdAndLocation) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.'
      })
    }

    const existingImages = Array.isArray(getAllProductByIdAndLocation.images)
      ? getAllProductByIdAndLocation.images.filter(Boolean)
      : getAllProductByIdAndLocation.image
        ? [getAllProductByIdAndLocation.image]
        : []

    const { urls: uploadedUrls, primaryUrl } = await uploadProductFiles(req)
    const rawOrder = parseJSON(imageOrder)
    const manifestProvided =
      imageOrder !== undefined && imageOrder !== null && imageOrder !== ''

    let gallery = null
    if (manifestProvided) {
      gallery = resolveImageGallery(rawOrder, uploadedUrls)
      const removed = existingImages.filter((u) => !gallery.includes(u))
      await Promise.allSettled(
        removed.map((u) => deleteFromCloudinary(u).catch(() => {}))
      )
    }

    let imageUrl = getAllProductByIdAndLocation.image
    if (manifestProvided) {
      imageUrl = gallery?.[0] || null
    } else if (uploadedUrls.length > 0) {
      imageUrl = uploadedUrls[0]
    } else if (primaryUrl) {
      imageUrl = primaryUrl
    } else if (_newImage) {
      imageUrl = _newImage
    }

    let parsedStores = []
    if (stores) {
      try {
        const raw = typeof stores === 'string' ? JSON.parse(stores) : stores
        parsedStores = normalizeStores(Array.isArray(raw) ? raw : [raw])
      } catch {
        parsedStores = []
      }
    }
    // T-9 / W3-y: when a tenant account edits without `stores`, judge the
    // product's CURRENT assignment, so a store-less draft cannot be activated
    // into a platform row visible on every outlet.
    let assignmentProvided = stores !== undefined
    let assignmentStoreIds = parsedStores
    if (!assignmentProvided && (await callerStoreIds(req)) !== null && (await hasProductStoreTable())) {
      const current = await db.product_store.findAll({ where: { product: id }, attributes: ['store'] })
      assignmentProvided = true
      assignmentStoreIds = current.map((row) => Number(row.store))
    }
    const assignmentDecision = assertSellableProductAssignment({
      assignmentProvided,
      storeIds: assignmentStoreIds,
      status:
        status !== undefined
          ? normalizeStatus(status)
          : getAllProductByIdAndLocation.status,
      isAvailable:
        isAvailable !== undefined
          ? isAvailable
          : getAllProductByIdAndLocation.isAvailable
    })
    if (!assignmentDecision.ok) {
      return res.status(400).json({
        success: false,
        code: assignmentDecision.code,
        field: assignmentDecision.field,
        message: assignmentDecision.message
      })
    }

    const editAssignmentError = await assertProductStoresAssignable(
      id,
      parsedStores
    )
    if (editAssignmentError) {
      return res.status(400).json({
        success: false,
        code: editAssignmentError.code,
        field: 'stores',
        message: editAssignmentError.message
      })
    }
    // HIGH-7 / PGA-02: same rule as create — outlets of the caller's tenant.
    if (
      stores !== undefined &&
      parsedStores.length > 0 &&
      !(await storesInCallerTenant(req, parsedStores))
    ) {
      return res.status(403).json({
        success: false,
        message: 'Anda hanya dapat mengubah produk untuk toko Anda sendiri'
      })
    }

    // BRD BR-02: after this edit, does the product take its stock from an
    // inventory item? Then every outlet selling it needs a link — the ones
    // sent here plus those already stored — and its own stock is left alone.
    if (inventoryMode !== undefined) assertModeSelectable(inventoryMode, getAllProductByIdAndLocation.inventoryMode)
    const resultingMode = inventoryMode !== undefined ? inventoryMode : getAllProductByIdAndLocation.inventoryMode
    const linksInventoryItem = isInventoryItemMode(resultingMode)
    let validatedLinks = null
    if (linksInventoryItem) {
      const sellingStores =
        stores !== undefined
          ? parsedStores
          : (
              await db.product_store.findAll({ where: { product: id }, attributes: ['store'], raw: true })
            ).map((r) => Number(r.store))
      validatedLinks = await validateInventoryLinks({
        links: (await scopedInventoryLinks(req, parseInventoryLinks(inventoryLinks))) || [],
        existing: await storedInventoryLinks(id),
        stores: sellingStores
      })
    }

    let parsedPriceTiers = []
    if (priceTiers) {
      try {
        parsedPriceTiers =
          normalizePriceTiers(typeof priceTiers === 'string' ? JSON.parse(priceTiers) : priceTiers)
      } catch {
        parsedPriceTiers = []
      }
    }

    // Resolve tax ID to full JSON object (tax column is JSONB)
    let normalizedTax = null
    const taxId = toIntOrNull(tax)
    if (taxId !== null) {
      // IDOR fix: was findByPk(taxId) with no store filter — a store A
      // admin could reference a store B tax config by id and have its
      // name/rate embedded into their own product, disclosing another
      // tenant's tax configuration and letting them apply a rate not
      // intended for their store. Mirrors taxConfig.js's own getById
      // convention: store: null is a global/default tax config visible
      // to everyone, a real store value is scoped to that store only.
      const taxScopeStore = req.storeId || req.user?.store
      const taxConfig = await db.taxConfig.findOne({
        where: {
          id: taxId,
          ...(req.user?.roleType !== 'super_admin' && taxScopeStore
            ? { [Op.or]: [{ store: taxScopeStore }, { store: null }] }
            : {})
        }
      })
      if (taxConfig) {
        normalizedTax = JSON.stringify({
          id: taxConfig.id,
          name: taxConfig.name,
          rate: taxConfig.rate
        })
      }
    }

    // PGA-08: a field the request does not carry keeps its stored value. Only
    // a value that is sent — '' / null included, which clears it — is
    // written. Before, every missing field was reset (name '', price 0,
    // points 0, supplier/tax null) and a missing `stock` was read as 0, so
    // `{ id, isAvailable: false }` zeroed the product and its outlet stock.
    const sent = (v) => v !== undefined
    const asBool = (v) => v === true || v === 'true' || v === '1' || v === 1
    const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v)
    const listToggle = (flag, list, storedFlag, storedList) => {
      if (!sent(flag) && !sent(list)) return undefined
      const on = sent(flag) ? asBool(flag) : asBool(storedFlag)
      if (!on) return []
      return sent(list) ? asJson(list) ?? [] : storedList ?? []
    }
    const existing = getAllProductByIdAndLocation
    const nextModifiers = listToggle(hasModifiers, modifiers, existing.hasModifiers, existing.modifiers)
    const nextOptions = listToggle(isOption, options, existing.isOption, existing.options)
    // SKU: a typed value replaces it (unique in the product's tenant); an
    // empty one keeps the stored code — a product never loses its SKU.
    const nextSku = normalizeSku(sku)
    if (nextSku && nextSku !== existing.sku) {
      const skuTenantId = stores !== undefined ? await resolveStoresTenant(parsedStores) : existing.tenantId
      await assertSkuFree(nextSku, skuTenantId, { excludeId: Number(id) })
    }

    const reqBody = {
      image: imageUrl,
      ...(gallery ? { images: gallery } : {}),
      ...(sent(nameProduct) ? { nameProduct } : {}),
      ...(sent(category) ? { category: toIntOrNull(category) } : {}),
      ...(sent(description) ? { description } : {}),
      ...(sent(price) ? { price } : {}),
      ...(sent(costPrice) ? { costPrice } : {}),
      ...(sent(stock) ? { stock } : {}),
      ...(sent(minStock) ? { minStock } : {}),
      ...(sent(unit) ? { unit } : {}),
      ...(sent(baseUnit) ? { baseUnit } : {}),
      ...(conversionFactor != null ? { conversionFactor: parseFloat(conversionFactor) } : {}),
      ...(sent(point) ? { point: point || 0 } : {}),
      ...(sent(redeemPoints) ? { redeemPoints: redeemPoints || 0 } : {}),
      ...(sent(barcode) ? { barcode: barcode || null } : {}),
      ...(nextSku ? { sku: nextSku } : {}),
      ...(sent(brand) ? { brand: brand || null } : {}),
      ...(sent(hasModifiers) ? { hasModifiers } : {}),
      ...(nextModifiers !== undefined ? { modifiers: nextModifiers } : {}),
      ...(sent(isOption) ? { isOption } : {}),
      ...(nextOptions !== undefined ? { options: nextOptions } : {}),
      ...(sent(isAvailable) ? { isAvailable } : {}),
      ...(sent(status) ? { status: normalizeStatus(status) } : {}),
      ...(sent(supplier) ? { supplier: toIntOrNull(supplier) } : {}),
      ...(sent(tax) ? { tax: normalizedTax } : {}),
      ...(sent(priceTiers) ? { priceTiers: parsedPriceTiers } : {}),
      ...(sent(currencyId) ? { currencyId: currencyId || null } : {}),
      ...(sent(currencyCode) ? { currencyCode: currencyCode || null } : {}),
      ...(sent(tipeProduk) ? { tipeProduk } : {}),
      ...(serviceConfig !== undefined ? { serviceConfig: normalizedServiceConfig } : {}),
      ...(inventoryMode !== undefined ? { inventoryMode } : {}),
      ...(allowDecimalQty !== undefined ? { allowDecimalQty: allowDecimalQty === true } : {}),
      // BA finding #3: composition is not editable here — it is the BOM's
      // recipe snapshot (bom.js refreshProductCosting). An edit that sent a
      // manual list used to overwrite it, leaving two diverging recipes.
      ...(sent(estimationTime) ? { estimationTime: estimationTime || 0 } : {}),
      ...(actorId !== null && actorId > 0 ? { modifiedBy: actorId } : {})
    }

    if (linksInventoryItem) {
      delete reqBody.stock
      delete reqBody.minStock
    }
    const stockSent = reqBody.stock !== undefined
    const newStock = Number(reqBody.stock) || 0
    // HIGH-7: storeId for per-store shadow stock must derive from trusted
    // server-side context (req.storeId / JWT claim), never unvalidated cookies.
    const storeId = isSuperAdmin(req)
      ? (req.storeId ?? (req.body?.storeId ? Number(req.body.storeId) : null))
      : (req.storeId ?? req.user?.store ?? null)

    // Everything below is a real business mutation (product row + per-store
    // shadow stock + audit ledger) that previously ran as four separate,
    // unlocked, non-transactional statements — a crash partway through
    // left the product row changed but the per-store stock and audit trail
    // untouched, and two concurrent edits of the same product could lose
    // one edit outright with no serialization at all. Locking the product
    // row here also re-reads stock fresh (instead of trusting the read
    // taken before the Cloudinary upload above, which could be stale by
    // the time this actually commits) so stockDiff reflects reality, not
    // a snapshot from before any concurrent writer's change.
    let editLocation
    let oldStock
    let stockDiff
    await db.sequelize.transaction(async (t) => {
      const lockedProduct = await Product.findOne({
        where: { id },
        lock: t.LOCK.UPDATE,
        transaction: t
      })
      oldStock = Number(lockedProduct.stock) || 0
      // No `stock` in the request = no stock change (PGA-08).
      stockDiff = linksInventoryItem || !stockSent ? 0 : newStock - oldStock

      const [, editRows] = await Product.update(reqBody, {
        returning: true,
        where: { id },
        transaction: t
      })
      editLocation = editRows[0]

      // Sync junction table
      if (stores !== undefined) {
        await syncProductStores(id, parsedStores, t)
        await adoptStoresTenant(id, parsedStores, t)
      }

      if (validatedLinks) await saveInventoryLinks(Number(id), validatedLinks, t)

      // Update per-store stock for the current store — atomic upsert + adjust
      if (storeId && stockDiff !== 0) {
        const diff = Math.floor(Number(stockDiff)) || 0
        await db.sequelize.query(
          `INSERT INTO product_store_stock (product, store, stock, "createdAt", "updatedAt")
           VALUES ($1, $2, 0, NOW(), NOW())
           ON CONFLICT (product, store) DO NOTHING`,
          { bind: [id, storeId], transaction: t }
        )
        await db.product_store_stock.update(
          { stock: db.sequelize.literal(`GREATEST(stock + ${diff}, 0)`) },
          { where: { product: id, store: storeId }, transaction: t }
        )
      } else if (!storeId && stockDiff !== 0) {
        // Super admin without a store context: keep every per-store row in
        // sync with the absolute product stock.
        await db.product_store_stock.update(
          { stock: newStock },
          { where: { product: id }, transaction: t }
        )
      }

      if (stockDiff !== 0) {
        await StockHistory.create(
          {
            product: id,
            referenceType: 'adjustment',
            quantityBefore: oldStock,
            quantityChange: stockDiff,
            quantityAfter: newStock,
            unit: reqBody.unit || 'pcs',
            notes:
              stockDiff > 0
                ? 'Stock adjustment: added'
                : 'Stock adjustment: reduced'
          },
          { transaction: t }
        )
      }
    })

    // Get first store for notification
    const firstStoreRow = (await hasProductStoreTable())
      ? await db.product_store.findOne({
          where: { product: id },
          attributes: ['store'],
          raw: true
        })
      : null

    // A partial edit has no nameProduct; name the product as it is saved.
    const savedName = editLocation?.nameProduct ?? existing.nameProduct
    createNotification({
      type: 'product_updated',
      store: firstStoreRow?.store || req.user?.store,
      referenceId: id,
      referenceType: 'product',
      params: [savedName],
      createdBy: req.user?.fullName || 'System'
    }).catch(console.error)
    createAudit(req, 'update', 'product', id, `Updated product: ${savedName}`)

    return res.status(200).json({
      success: true,
      message: 'Sukses Ubah Product',
      data: editLocation?.dataValues
    })
  } catch (error) {
    if (error instanceof InventoryLinkError) {
      return res.status(error.statusCode).json(inventoryLinkErrorBody(error))
    }
    if (error instanceof SkuTakenError) return res.status(409).json(skuTakenBody(error))
    if (isSkuUniqueViolation(error)) {
      return res.status(409).json(skuTakenBody({ message: 'SKU sudah dipakai produk lain' }))
    }
    console.error('ERROR =>', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

exports.deleteProductByIdAndLocation = async (req, res) => {
  // PGA-33: the route is DELETE /delete-product/:id; the id used to be read
  // from the body only, so a request without one reached a WHERE id =
  // undefined and answered 500. The path id wins; the body stays a fallback
  // for older clients.
  const id = Number(req.params?.id ?? req.body?.id)
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ success: false, message: 'A valid product id is required' })
  }
  try {
    // IDOR fix: was findByPk(id) with no ownership check.
    const product = await findProductInScope(req, id)

    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      })
    }

    // Get first store for notification before soft-delete
    const firstStoreRow = (await hasProductStoreTable())
      ? await db.product_store.findOne({
          where: { product: id },
          attributes: ['store'],
          raw: true
        })
      : null

    await Product.destroy({
      where: { id }
    })

    createNotification({
      type: 'product_deleted',
      store: firstStoreRow?.store || req.user?.store,
      referenceId: id,
      referenceType: 'product',
      params: [product.nameProduct || 'Unknown'],
      createdBy: req.user?.fullName || 'System'
    }).catch(console.error)
    createAudit(
      req,
      'delete',
      'product',
      id,
      `Deleted product: ${product.nameProduct}`
    )

    return res.status(200).json({
      success: true,
      message: 'Success Hapus Product'
    })
  } catch (error) {
    console.error('ERROR =>', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

// Download Excel Template By Excel with dropdown list of categories by storeId
exports.exportProduct = async (req, res) => {
  const { storeId } = req.params

  const workbook = new excelJS.Workbook()
  const worksheet = workbook.addWorksheet('Product')

  worksheet.columns = [
    { header: 'No.', key: 's_no', width: 10 },
    { header: 'Name Product', key: 'nameProduct', width: 20 },
    { header: 'Image', key: 'image', width: 20 },
    { header: 'Name', key: 'name', width: 20 },
    { header: 'Description', key: 'description', width: 20 },
    { header: 'Category', key: 'category', width: 20 },
    { header: 'Price', key: 'price', width: 20 }
  ]

  worksheet.getRow(1).font = { bold: true }

  try {
    const storeIdNum = Number(storeId)
    let categories
    if (storeIdNum && (await hasCategoryStoreTable())) {
      // Use junction table to find categories assigned to this store
      const categoryIds = await db.category_store
        .findAll({
          where: { store: storeIdNum },
          attributes: ['category'],
          raw: true
        })
        .then((rows) => rows.map((r) => r.category))
      categories =
        categoryIds.length > 0
          ? await Category.findAll({
              where: { id: { [Op.in]: categoryIds }, status: 'active' },
              attributes: ['name']
            })
          : []
    } else {
      categories = await Category.findAll({
        where: { status: 'active' },
        attributes: ['name']
      })
    }

    if (!categories.length) {
      return res
        .status(404)
        .json({ success: false, message: 'No categories found for this store' })
    }

    const categoryList = categories.map((cat) => cat.name).join(',')

    worksheet.getCell('F2').dataValidation = {
      type: 'list',
      allowBlank: true,
      formula1: `"${categoryList}"`,
      showDropDown: true
    }

    const buffer = await workbook.xlsx.writeBuffer()

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    res.setHeader(
      'Content-Disposition',
      'attachment; filename=product_template.xlsx'
    )

    res.send(buffer)
  } catch (err) {
    console.error('Error exporting product Excel file: ', err)
    res.status(500).send({
      success: false,
      message: 'Something went wrong while generating the Excel file',
      error: err.message
    })
  }
}

// Download Product Data as Excel
exports.downloadData = async (req, res) => {
  const store = req.storeId

  const workbook = new excelJS.Workbook()
  const worksheet = workbook.addWorksheet('Products')

  worksheet.columns = [
    { header: 'No', key: 'no', width: 5 },
    { header: 'Nama Produk', key: 'nameProduct', width: 25 },
    { header: 'Kategori', key: 'category', width: 20 },
    { header: 'Harga', key: 'price', width: 15 },
    { header: 'Stok', key: 'stock', width: 10 },
    { header: 'Status', key: 'status', width: 10 }
  ]

  try {
    const where = {}
    if (store && (await hasProductStoreTable())) {
      where[Op.or] = [
        getProductStoreSubQuery(Number(store)),
        getUnassignedProductSubQuery()
      ]
    }
    const products = await Product.findAll({
      where,
      include: [{ model: Category, as: 'categoryData', attributes: ['name'] }],
      order: [['createdAt', 'ASC']]
    })

    products.forEach((p, i) => {
      worksheet.addRow({
        no: i + 1,
        nameProduct: p.nameProduct,
        category: p.categoryData?.name || '',
        price: p.price,
        stock: p.stock || 0,
        status: p.status === 'active' ? 'Aktif' : 'Nonaktif'
      })
    })

    const buffer = await workbook.xlsx.writeBuffer()
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=products_${Date.now()}.xlsx`
    )
    res.send(buffer)
  } catch (err) {
    console.error('Error downloading products:', err)
    res.status(500).json({
      success: false,
      message: 'Gagal mengunduh produk',
      error: err.message
    })
  }
}

// PGA-23 (2026-11-08): the names a product sheet may offer or resolve are only
// what the caller may use — its own outlets, and categories / suppliers / tax
// configs that are shared or assigned to one of those outlets. The template
// (2026-12-29) and the importer read the same lists: the template used to hand
// out every tenant's.
const sheetLookups = async (req) => {
  const scopeIds = await callerStoreIds(req) // null = global caller
  const inScope = (ids) => scopeIds === null || ids.some((id) => scopeIds.includes(Number(id)))
  const [categoriesAll, suppliersAll, taxConfigsAll, storesAll] = await Promise.all([
    Category.findAll({ attributes: ['id', 'name'], include: [{ model: db.category_store, as: 'storeAssignments', attributes: ['store'], required: false }] }),
    db.supplier.findAll({ attributes: ['id', 'name', 'store', 'status'] }),
    db.taxConfig.findAll({ attributes: ['id', 'name', 'rate', 'store', 'status'] }),
    db.location.findAll({ attributes: ['id', 'name', 'status'], order: [['name', 'ASC']] })
  ])
  const storeListOf = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(Number).filter((n) => n > 0)
  return {
    scopeIds,
    categories: categoriesAll.filter((c) => {
      const assigned = (c.storeAssignments || []).map((r) => Number(r.store))
      return assigned.length === 0 || inScope(assigned)
    }),
    suppliers: suppliersAll.filter((x) => { const st = storeListOf(x.store); return st.length === 0 || inScope(st) }),
    taxConfigs: taxConfigsAll.filter((x) => x.store == null || inScope([x.store])),
    stores: scopeIds === null ? storesAll : storesAll.filter((l) => scopeIds.includes(Number(l.id)))
  }
}

// Download Product Template
exports.downloadTemplate = async (req, res) => {
  try {
    const { scopeIds, categories, ...lookups } = await sheetLookups(req)

    if (!categories.length) {
      return res.status(404).json({
        success: false,
        message: 'Tidak ada kategori. Silakan buat kategori terlebih dahulu.'
      })
    }

    const isActive = (row) => row.status === 'active'
    const suppliers = lookups.suppliers.filter(isActive)
    const taxConfigs = lookups.taxConfigs.filter(isActive)
    const stores = lookups.stores.filter(isActive)

    // Only products sold at the caller's outlets. A shared (outlet-less)
    // product is left out: importing the sheet again would claim it.
    const existingProducts = await Product.findAll({
      where: scopeIds === null ? {} : { [Op.and]: [getProductStoreSubQuery(scopeIds)] },
      include: [{ model: Category, as: 'categoryData', attributes: ['name'] }],
      order: [['id', 'ASC']]
    })

    const supplierMap = {}
    suppliers.forEach((s) => {
      supplierMap[s.id] = s.name
    })
    const taxMap = {}
    taxConfigs.forEach((t) => {
      taxMap[t.id] = `${t.name} (${t.rate}%)`
    })

    // Resolve store assignments via junction table
    const productIds = existingProducts.map((p) => p.id)
    const storeRows =
      productIds.length > 0 && (await hasProductStoreTable())
        ? await db.product_store.findAll({
            where: { product: { [Op.in]: productIds } },
            attributes: ['product', 'store'],
            raw: true
          })
        : []
    const productStoreMap = {}
    storeRows.forEach((r) => {
      if (!productStoreMap[r.product]) productStoreMap[r.product] = []
      productStoreMap[r.product].push(r.store)
    })

    const productsWithData = existingProducts.map((p) => {
      let taxName = ''
      if (p.tax) {
        const taxData = typeof p.tax === 'string' ? JSON.parse(p.tax) : p.tax
        taxName = taxData?.name
          ? `${taxData.name} (${taxData.rate}%)`
          : taxMap[p.tax] || ''
      }
      return {
        id: p.id,
        nameProduct: p.nameProduct,
        sku: p.sku || '',
        barcode: p.barcode || '',
        brand: p.brand || '',
        description: p.description || '',
        categoryName: p.categoryData?.name || '',
        tipeProduk: p.tipeProduk || 'menu',
        store: productStoreMap[p.id] || [],
        unit: p.unit || 'pcs',
        baseUnit: p.baseUnit || 'pcs',
        conversionFactor: p.conversionFactor || 1,
        supplierName: supplierMap[p.supplier] || '',
        taxName,
        price: p.price || 0,
        costPrice: p.costPrice || 0,
        stock: p.stock || 0,
        minStock: p.minStock || 0,
        point: p.point || 0,
        redeemPoints: p.redeemPoints || 0,
        status: p.status,
        isAvailable: p.isAvailable,
        isOption: p.isOption,
        options: p.options || []
      }
    })

    const buffer = await downloadProductTemplate({
      categories,
      existingProducts: productsWithData,
      suppliers,
      taxConfigs,
      stores
    })

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    res.setHeader(
      'Content-Disposition',
      'attachment; filename=template_produk.xlsx'
    )

    res.send(buffer)
  } catch (err) {
    console.error('Error downloading template:', err)
    res.status(500).json({
      success: false,
      message: 'Gagal mengunduh template',
      error: err.message
    })
  }
}

// Import Product from Excel Template
exports.importProduct = async (req, res) => {
  const excelFile = req.files?.['file']?.[0]
  if (!excelFile) {
    return res.status(400).json({
      success: false,
      message: 'File Excel diperlukan'
    })
  }

  try {
    const excelBuffer = fs.readFileSync(excelFile.path)
    const products = await parseProductTemplate(excelBuffer)

    if (!products.length) {
      return res.status(400).json({
        success: false,
        message: 'Data produk tidak ditemukan di file Excel'
      })
    }

    const imageFiles = req.files?.['images'] || []
    const imageMap = {}
    imageFiles.forEach((file) => {
      const baseName = file.originalname.replace(/\.[^/.]+$/, '').toLowerCase()
      imageMap[baseName] = file.path
    })

    const { scopeIds, categories, suppliers, taxConfigs, stores } = await sheetLookups(req)

    const categoryMap = categories.reduce((acc, cat) => {
      acc[cat.name.toLowerCase()] = cat.id
      return acc
    }, {})
    const supplierMap = suppliers.reduce((acc, s) => {
      acc[s.name.toLowerCase()] = s.id
      return acc
    }, {})
    const taxMap = taxConfigs.reduce((acc, t) => {
      const label = `${t.name} (${t.rate}%)`.toLowerCase()
      acc[label] = { id: t.id, name: t.name, rate: t.rate }
      return acc
    }, {})

    // ponytail: case-insensitive store name lookup for manual entry tolerance
    const storeByName = {}
    stores.forEach((s) => {
      storeByName[s.name.toLowerCase().trim()] = s.id
    })

    const parseOptions = (val) => {
      if (!val) return []
      try {
        const parsed = JSON.parse(val)
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      }
    }

    // Phase 1: Validate all products before touching DB
    const validationErrors = []
    // Fetch existing SKUs (including soft-deleted) for uniqueness check.
    // W3-1: SKUs are unique per tenant — a scoped caller only collides with
    // its own tenant's SKUs (another tenant's SKU is neither a conflict nor
    // something it may learn exists). A global caller keeps the full view.
    const skuTenantWhere = await importSkuTenantWhere(scopeIds)
    const existingSkus = await Product.findAll({
      attributes: ['id', 'sku', 'deletedAt'],
      paranoid: false,
      where: { sku: { [Op.ne]: null }, ...skuTenantWhere }
    })
    const skuMap = new Map(
      existingSkus.map((p) => [p.sku, { id: p.id, deleted: !!p.deletedAt }])
    )

    for (const product of products) {
      if (!product.nameProduct) {
        validationErrors.push({ no: product.no, message: 'Nama produk kosong' })
        continue
      }
      const catId = product.category
        ? categoryMap[product.category.toLowerCase()]
        : null
      if (!catId && product.category) {
        validationErrors.push({
          no: product.no,
          message: `Kategori "${product.category}" tidak ditemukan`
        })
        continue
      }
      if (!catId) {
        validationErrors.push({
          no: product.no,
          message: 'Kategori harus diisi'
        })
        continue
      }
      // Check SKU uniqueness: skip if same product (by No) OR soft-deleted (will restore)
      if (product.sku && skuMap.has(product.sku)) {
        const owner = skuMap.get(product.sku)
        const no = parseInt(product.no)
        if (owner.id !== no && !owner.deleted) {
          validationErrors.push({
            no: product.no,
            message: `SKU "${product.sku}" sudah terdaftar`
          })
          continue
        }
      }
    }

    if (validationErrors.length) {
      const msgDetail = validationErrors
        .map((e) => `Baris ${e.no}: ${e.message}`)
        .join(', ')
      return res.status(400).json({
        success: false,
        message: `Gagal validasi (${validationErrors.length}): ${msgDetail}`,
        data: { created: [], updated: [], errors: validationErrors }
      })
    }

    // Phase 2: Upsert within transaction (No = ID)
    const sequelize = db.sequelize
    const t = await sequelize.transaction()
    const results = { created: [], updated: [], errors: [] }

    try {
      for (const product of products) {
        try {
          const categoryId = categoryMap[product.category.toLowerCase()]
          const supplierId = product.supplier
            ? supplierMap[product.supplier.toLowerCase()] || null
            : null
          const taxData = product.tax
            ? taxMap[product.tax.toLowerCase()] || null
            : null

          const statusValue =
            String(product.status).toLowerCase() === 'draft'
              ? 'draft'
              : String(product.status).toLowerCase() === 'aktif'
                ? 'active'
                : 'inactive'
          const isOptionValue = String(product.isOption).toLowerCase() === 'ya'
          const isAvailableValue =
            String(product.isAvailable).toLowerCase() === 'ya'

          const storeCell = product.store
          const storeName = storeCell ? String(storeCell).trim() : ''
          const storeNameLower = storeName.toLowerCase()
          const isAllStores = [
            '',
            'all stores',
            'pilih semua',
            'semua toko'
          ].includes(storeNameLower)
          const storeId = isAllStores
            ? null
            : storeByName[storeNameLower] || null

          // HIGH-7 / PGA-23: a named outlet must be one of the caller's (the
          // lookup above only holds those); "Semua Toko" means every outlet
          // of the caller — only a global super admin leaves it unassigned.
          if (storeName && !isAllStores && !storeId) {
            throw new Error(
              `Anda tidak memiliki izin untuk mengimport produk ke toko "${storeName}"`
            )
          }
          const rowStores = storeId
            ? [storeId]
            : scopeIds === null
              ? []
              : scopeIds.map(Number)
          const effectiveImportStoreId = rowStores.length === 1 ? rowStores[0] : null

          const productData = {
            nameProduct: product.nameProduct,
            sku: product.sku || null,
            barcode: product.barcode || null,
            brand: product.brand || null,
            description: product.description || null,
            category: categoryId,
            tipeProduk: product.tipeProduk || 'menu',
            unit: product.unit || 'pcs',
            baseUnit: product.baseUnit || 'pcs',
            conversionFactor: product.conversionFactor || 1,
            supplier: supplierId,
            tax: taxData ? JSON.stringify(taxData) : null,
            price: product.price || 0,
            costPrice: product.costPrice || 0,
            stock: product.stock || 0,
            minStock: product.minStock || 0,
            point: product.point || 0,
            redeemPoints: product.redeemPoints || 0,
            status: statusValue,
            isAvailable: isAvailableValue,
            isOption: isOptionValue,
            options: parseOptions(product.options)
          }

          const productFileName = product.nameProduct
            .toLowerCase()
            .replace(/\s+/g, '-')
          let imageUrl = null
          if (imageMap[productFileName]) {
            imageUrl = await uploadToCloudinary(
              imageMap[productFileName],
              'pos-app-products'
            )
          }

          const no = parseInt(product.no)
          let existingProduct = null
          if (no) {
            existingProduct = await findProductInScope(req, no, {
              transaction: t,
              paranoid: false
            })
            // A number that is not one of the caller's products is a plain row
            // number (sheets made before 2026-12-29 numbered the empty rows).
          }
          // Fallback: find by SKU if No didn't match (handles old templates)
          if (!existingProduct && product.sku) {
            const bySku = await Product.findOne({
              where: { sku: product.sku, ...skuTenantWhere },
              paranoid: false,
              transaction: t
            })
            if (bySku) {
              if (scopeIds !== null) {
                const inScope = await findProductInScope(req, bySku.id, {
                  transaction: t,
                  paranoid: false
                })
                if (!inScope) {
                  throw new Error(
                    `Produk dengan SKU "${product.sku}" milik toko lain`
                  )
                }
              }
              existingProduct = bySku
            }
          }

          if (existingProduct) {
            if (existingProduct.deletedAt) {
              await existingProduct.restore({ transaction: t })
            }
            // PGA-23: an import update never rewrites stock — the sheet value
            // used to overwrite product.stock only, leaving it unequal to the
            // outlet rows. Stock changes go through adjustment / opname.
            const { stock: _ignoredStock, ...updateData } = productData
            await existingProduct.update(
              {
                ...updateData,
                image: imageUrl || existingProduct.image,
                modifiedBy: req.user?.id || null
              },
              { transaction: t }
            )

            // Sync junction table
            if (rowStores.length > 0) {
              await syncProductStores(existingProduct.id, rowStores, t)
              await adoptStoresTenant(existingProduct.id, rowStores, t)
            }

            results.updated.push({
              id: existingProduct.id,
              nameProduct: existingProduct.nameProduct
            })
          } else {
            const newProduct = await Product.create(
              {
                ...productData,
                tenantId: await resolveStoresTenant(rowStores, t),
                image: imageUrl || null,
                createdBy: req.user?.id || null
              },
              { transaction: t }
            )

            // Create junction rows
            if (rowStores.length > 0) {
              await syncProductStores(newProduct.id, rowStores, t)
            }

            // PGA-23: the opening stock lives in the outlet rows (DR-14 —
            // a missing row reads 0), split across the row's outlets like
            // add-product does. Without an outlet it has nowhere to live.
            const openingStock = Number(productData.stock) || 0
            if (openingStock > 0 && rowStores.length === 0) {
              throw new Error(
                'Stok awal hanya bisa disimpan ke toko tertentu. Isi kolom Store, atau kosongkan Stok.'
              )
            }
            if (rowStores.length > 0) {
              const perStore = Math.floor(openingStock / rowStores.length)
              const remainder = openingStock - perStore * rowStores.length
              for (let i = 0; i < rowStores.length; i++) {
                await db.product_store_stock.create(
                  {
                    product: newProduct.id,
                    store: rowStores[i],
                    stock: i === 0 ? perStore + remainder : perStore,
                    updatedAt: new Date()
                  },
                  { transaction: t }
                )
              }
            }

            if (productData.stock > 0) {
              await StockHistory.create(
                {
                  product: newProduct.id,
                  store: effectiveImportStoreId || null,
                  referenceType: 'adjustment',
                  quantityBefore: 0,
                  quantityChange: productData.stock,
                  quantityAfter: productData.stock,
                  unit: productData.unit || 'pcs',
                  notes: 'Initial stock from import',
                  createdBy: req.user?.id || null
                },
                { transaction: t }
              )
            }

            results.created.push({
              id: newProduct.id,
              nameProduct: newProduct.nameProduct
            })
          }
        } catch (err) {
          const detail = err.errors?.[0]?.message || err.message
          results.errors.push({ no: product.no, message: detail })
          break
        }
      }

      if (results.errors.length > 0) {
        await t.rollback()
        const msgDetail = results.errors
          .map((e) => `Baris ${e.no}: ${e.message}`)
          .join(', ')
        return res.status(400).json({
          success: false,
          message: `Gagal import: ${msgDetail}`,
          data: results
        })
      }

      await t.commit()

      const totalOk = results.created.length + results.updated.length
      const msgDetail = results.errors.length
        ? `. ${results.errors.length} error: ${results.errors.map((e) => `Baris ${e.no}: ${e.message}`).join(', ')}`
        : ''
      createAudit(
        req,
        'import',
        'product',
        null,
        `Imported ${totalOk} products (${results.created.length} new, ${results.updated.length} updated)${msgDetail}`
      )

      res.status(200).json({
        success: true,
        message: `Berhasil import ${totalOk} produk${msgDetail}`,
        data: results
      })
    } catch (err) {
      await t.rollback()
      console.error('Error importing products:', err)
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          message: 'Gagal mengimport produk',
          error: err.message
        })
      }
    }
  } catch (err) {
    console.error('Error importing products:', err)
    res.status(500).json({
      success: false,
      message: 'Gagal mengimport produk',
      error: err.message
    })
  }
}

// Simple goods sheet (V1 F-7): one outlet, few columns, preview first.
exports.downloadSimpleTemplate = async (req, res) => {
  try {
    const buffer = await simpleImport.buildTemplate()
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', 'attachment; filename=contoh-impor-barang.xlsx')
    return res.send(buffer)
  } catch (error) {
    console.error('Error building simple product template:', error)
    return res.status(500).json({ success: false, message: 'Gagal mengunduh contoh file' })
  }
}

// ?dryRun=1 answers the plan without writing. Any faulty row refuses the whole
// file; rows that already exist are skipped, so a repeated upload adds nothing.
exports.importSimpleProducts = async (req, res) => {
  try {
    const storeId = Number(req.query.store)
    if (!Number.isInteger(storeId) || storeId <= 0) {
      return res.status(400).json({ success: false, code: 'STORE_REQUIRED', message: 'Pilih satu outlet dulu.' })
    }
    if (!(await storesInCallerTenant(req, [storeId]))) {
      return res.status(403).json({ success: false, code: 'FOREIGN_STORE', message: 'Anda hanya dapat mengakses data di toko Anda' })
    }
    if (!req.file?.buffer) {
      return res.status(400).json({ success: false, code: 'IMPORT_FILE_INVALID', message: 'Pilih file Excel dulu.' })
    }
    const tenantId = await resolveStoresTenant([storeId])
    if (tenantId == null) {
      return res.status(422).json({ success: false, code: 'STORE_TENANT_REQUIRED', message: 'Outlet ini belum terhubung ke tenant. Hubungkan outlet ke tenant dulu.' })
    }
    const scope = { storeId, tenantId, userId: req.user?.id }
    const answer = (plan, extra) => ({
      success: true,
      data: { ...extra, counts: plan.counts, newCategories: plan.newCategories, rows: plan.rows }
    })

    if (['1', 'true'].includes(String(req.query.dryRun))) {
      return res.status(200).json(answer(await simpleImport.buildPlan(req.file.buffer, scope), { saved: false }))
    }

    const plan = await db.sequelize.transaction(async (t) => {
      await simpleImport.lockTenant(tenantId, t)
      const fresh = await simpleImport.buildPlan(req.file.buffer, scope, t)
      if (fresh.counts.error === 0) await simpleImport.applyPlan(fresh, scope, t)
      return fresh
    })
    if (plan.counts.error > 0) {
      return res.status(400).json({
        success: false,
        code: 'IMPORT_ROWS_INVALID',
        message: `Ada ${plan.counts.error} baris yang perlu diperbaiki. Belum ada barang yang disimpan.`
      })
    }
    if (plan.counts.new > 0) {
      createAudit(req, 'import', 'product', null, `Imported ${plan.counts.new} products from the simple sheet (${plan.counts.skipped} already existed)`)
    }
    return res.status(200).json(answer(plan, { saved: true }))
  } catch (error) {
    if (error instanceof simpleImport.ImportFileError) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message })
    }
    if (isSkuUniqueViolation(error)) {
      return res.status(409).json(skuTakenBody({ message: 'SKU sudah dipakai produk lain' }))
    }
    console.error('Error importing simple products:', error)
    return res.status(500).json({ success: false, message: 'Gagal mengimpor barang' })
  }
}

exports.getProductById = async (req, res) => {
  try {
    const id = req.params.id || req.query.id

    // IDOR fix: was findByPk(id) with no ownership check — product has no
    // store column, scoped through the product_store junction table.
    const product = await findProductInScope(req, id, {
      include: [
        { model: Category, as: 'categoryData', attributes: ['id', 'name'] }
      ]
    })

    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      })
    }

    const data = product.toJSON()
    if (typeof data.options === 'string') {
      try {
        data.options = JSON.parse(data.options)
      } catch {
        data.options = []
      }
    }
    if (typeof data.modifiers === 'string') {
      try {
        data.modifiers = JSON.parse(data.modifiers)
      } catch {
        data.modifiers = []
      }
    }
    if (typeof data.priceTiers === 'string') {
      try {
        data.priceTiers = JSON.parse(data.priceTiers)
      } catch {
        data.priceTiers = []
      }
    }
    if (typeof data.composition === 'string') {
      try {
        data.composition = JSON.parse(data.composition)
      } catch {
        data.composition = []
      }
    }

    // Resolve store assignments from junction table
    const storeRows = (await hasProductStoreTable())
      ? await db.product_store.findAll({
          where: { product: Number(id) },
          attributes: ['store'],
          raw: true
        })
      : []
    const storeIds = storeRows.map((r) => r.store)
    const locations =
      storeIds.length > 0
        ? await db.location.findAll({
            where: { id: storeIds },
            attributes: ['id', 'name']
          })
        : []
    const locationMap = {}
    locations.forEach((l) => {
      locationMap[l.id] = l.name
    })
    data.store = storeIds.map((storeId) => ({
      id: storeId,
      name: locationMap[storeId] || null
    }))
    // FR-02: stock, minimum and cost of a linked finished good, per outlet,
    // read from its inventory item. A store-bound caller sees its own.
    data.inventoryLinks = isInventoryItemMode(data.inventoryMode)
      ? await describeInventoryLinks(Number(id), { store: isSuperAdmin(req) ? null : req.storeId ?? null })
      : []

    return res.status(200).json({
      success: true,
      message: 'Success',
      data
    })
  } catch (error) {
    console.error('Error =>', error)
    return res.status(500).json({
      success: false,
      message: 'Internal Server Error'
    })
  }
}
