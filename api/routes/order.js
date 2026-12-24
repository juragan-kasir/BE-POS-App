const express = require('express')
const router = express.Router()
const rateLimit = require('express-rate-limit')
const { ipKeyGenerator } = rateLimit
const orderController = require('../controller/order')
const authorization = require('../../utils/authorization')
const { validateStoreAccess } = require('../../utils/storeValidation')
const { requireCapability } = require('../../utils/financialCapabilities')
const { validate } = require('../middleware/validate')
const { refuseClosedTenantStore, refuseDisabledQr } = require('../middleware/demoStoreGate')
const {
  createOrderSchema,
  updateOrderStatusSchema,
  reconcileOrderSchema,
  updateOrderItemStatusSchema,
  openBillSchema,
  addOrderItemsSchema,
  addCustomerOrderItemsSchema,
  collectOrderPaymentSchema
} = require('../validation/schemas')

// FND-002 (security) — dedicated rate limiter for the anonymous QR order
// creation endpoint. SEC-004 idempotency only replays the SAME
// (store, idempotencyKey); an attacker can spin a unique key per request (or
// omit the key entirely) and flood pending orders. Bucket key is
// <store>:<clientIP> so customers sharing one store's NAT never consume
// another store's budget.
//
// NOTE: first-layer mitigation only. express-rate-limit's default MemoryStore
// is per-process / per-serverless-instance (Vercel has no Redis or shared
// limiter here), so this is NOT a globally coordinated ceiling across cold
// starts, concurrent instances, or rotated IPs.
//
// Store is pre-parsed here just for keying. Values that fail a quick integer
// check collapse into one 'invalid:<ip>' bucket (they can never mint unlimited
// per-store buckets); the controller would reject such bodies with 400 before
// any DB order write, so this only ever throttles malformed traffic.
const customerCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // Tune via CUSTOMER_ORDER_RATE_LIMIT; default 50 orders per (store, IP) per
  // 15 min is comfortable for legitimate multi-customer QR ordering on shared
  // NAT networks while bounding trivial floods.
  max: Number.parseInt(process.env.CUSTOMER_ORDER_RATE_LIMIT, 10) || 50,
  keyGenerator: (req) => {
    const store = Number(req.body && req.body.store)
    const storeKey = Number.isInteger(store) && store > 0 ? store : 'invalid'
    return `${storeKey}:${ipKeyGenerator(req.ip)}`
  },
  message: {
    success: false,
    message: 'Too many requests, please try again later.'
  }
})

// FG-PRICE-02: the diner's summary re-quotes as the cart changes, so this
// read-only route allows more calls than order creation; same per-(store, IP)
// keying.
const customerQuoteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  keyGenerator: (req) => {
    const store = Number(req.body && req.body.store)
    const storeKey = Number.isInteger(store) && store > 0 ? store : 'invalid'
    return `quote:${storeKey}:${ipKeyGenerator(req.ip)}`
  },
  message: {
    success: false,
    message: 'Too many requests, please try again later.'
  }
})

const customerReviewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => {
    const device = String(req.body?.deviceId || '').slice(0, 64) || 'no-device'
    return `${device}:${ipKeyGenerator(req.ip)}`
  },
  message: {
    success: false,
    message: 'Too many reviews, please try again later.'
  }
})

// Order CRUD - All authenticated users (POS operations)
router.post(
  '/create',
  authorization,
  validateStoreAccess,
  requireCapability('payment.collect', { entity: 'order' }),
  validate(createOrderSchema),
  orderController.createOrder
)
// E2E audit #8 open bill (batch B9): save a dine-in order unpaid, and add
// rounds of items to it until it is paid (same sellers as /create).
router.post(
  '/open-bill',
  authorization,
  validateStoreAccess,
  requireCapability('payment.collect', { entity: 'order' }),
  validate(openBillSchema),
  orderController.createOpenBill
)
router.post(
  '/:id/items',
  authorization,
  validateStoreAccess,
  requireCapability('payment.collect', { entity: 'order', entityIdFrom: (req) => req.params.id }),
  validate(addOrderItemsSchema),
  orderController.addOrderItems
)
// DR-11 / DR-17: read-only server quote for the counter checkout — the
// same resolver as /create, so the displayed total is the charged total.
router.post(
  '/quote',
  authorization,
  validateStoreAccess,
  validate(createOrderSchema),
  orderController.quoteOrder
)
router.get(
  '/get-orders',
  authorization,
  validateStoreAccess,
  orderController.getOrdersByStore
)
router.get(
  '/get-order/:id',
  authorization,
  validateStoreAccess,
  orderController.getOrderById
)
router.get(
  '/kitchen',
  authorization,
  validateStoreAccess,
  orderController.getKitchenOrders
)
router.put(
  '/update-status',
  authorization,
  validateStoreAccess,
  validate(updateOrderStatusSchema),
  orderController.updateOrderStatus
)
// G-19 (BA §35.10 I / finding P-5): manual reconciliation of a legacy order
// whose cached paid the ledger cannot explain. Elevated (owner/admin), reason
// required, audited; it does not settle ordinary orders.
router.put(
  '/reconcile',
  authorization,
  validateStoreAccess,
  requireCapability('order.reconcile', {
    entity: 'order',
    entityIdFrom: (req) => req.body.id
  }),
  validate(reconcileOrderSchema),
  orderController.reconcileOrder
)
router.put(
  '/update-item-status',
  authorization,
  validateStoreAccess,
  validate(updateOrderItemStatusSchema),
  orderController.updateOrderItemStatus
)
// Customer-facing (no auth)
// DR-33 / G-15: an outlet of an expired demo or suspended tenant takes no
// customer orders.
router.use(
  [
    '/customer-table',
    '/customer-menu',
    '/customer-orders',
    '/customer-create',
    '/customer-quote',
    '/customer-tax-rate',
    '/customer-reviews',
    '/customer-review'
  ],
  refuseClosedTenantStore
)
router.use('/customer-order/:token', refuseClosedTenantStore)
router.use(['/customer-menu', '/customer-create', '/customer-quote', '/customer-order/:token/items'], refuseDisabledQr)
router.get('/customer-table', orderController.getCustomerTable)
router.get('/customer-menu', orderController.getCustomerMenu)
router.get('/customer-orders', orderController.getCustomerOrders)
// :token is the order's opaque publicToken (not its database id) —
// required so this unauthenticated route can't be used to enumerate
// other stores' orders. See api/controller/order.js: getCustomerOrder.
router.get('/customer-order/:token', orderController.getCustomerOrder)
router.post('/customer-create', customerCreateLimiter, orderController.createCustomerOrder)
router.post(
  '/customer-order/:token/items',
  customerCreateLimiter,
  validate(addCustomerOrderItemsSchema),
  orderController.addCustomerOrderItems
)
router.post('/customer-quote', customerQuoteLimiter, orderController.quoteCustomerOrder)
router.get('/receipt-html/:token', orderController.getReceiptHTML)
router.get('/customer-tax-rate', orderController.getCustomerTaxRate)
router.get('/customer-reviews', orderController.getProductReviews)
router.post(
  '/customer-review',
  customerReviewLimiter,
  orderController.createCustomerReview
)


// Generic partial/full collection (laundry DP/pelunasan, open bill settlement)
router.post(
  '/:id/payments',
  authorization,
  validateStoreAccess,
  requireCapability('payment.collect', { entity: 'order', entityIdFrom: (req) => req.params.id }),
  validate(collectOrderPaymentSchema),
  orderController.collectOrderPayment
)

module.exports = router
