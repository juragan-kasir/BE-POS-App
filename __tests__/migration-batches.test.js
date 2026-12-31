process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// D-08 E2 Option C — bounded batch contract + batched runner.
// Pure: batches are evaluated from supplied repository files and a supplied
// SequelizeMeta name list, and the runner is exercised with an injected
// preflight, spawn and ledger reader. No database is touched and
// sequelize-cli is never started by these tests.
const fs = require('fs')
const path = require('path')

const batches = require('../scripts/migration-batches')
const runner = require('../scripts/run-migrations')
const preflight = require('../scripts/check-migration-preflight')
const rules = require('../scripts/migration-dispositions')
const harness = require('../scripts/rehearse-staging')
const { discoverMigrationFiles } = require('../scripts/check-production-schema')

const FILES = discoverMigrationFiles()
const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations')

const ORIGINAL_E2_13 = [
  '20260613000003-insert-default-roles.js',
  '20260810000002-add-goods-request-menu-access.js',
  '20260827000004-add-my-shift-access-menu.js',
  '20260902000002-add-business-trip-menu-access.js',
  '20261001000001-purchase-monetary-bigint.js',
  '20261001000002-goods-receipt-item-qty-decimal.js',
  '20261001000003-goods-receipt-idempotency.js',
  '20261002000001-fractional-stock-decimal.js',
  '20261004000001-stock-opname-decimal.js',
  '20261006000001-stock-transfer-idempotency-decimal.js',
  '20261007000001-add-dr20-foundation-fields-to-audit-log.js',
  '20261011000001-add-reactivated-at-to-tenant-membership.js',
  '20261012000001-d05-member-identity-uniqueness.js'
]
const M1 = '20261013000001-p1-transaction-attribution.js'
const M2 = '20261013000002-p1-transaction-linkage-fks.js'
const M5 = '20261013000004-p1-register-close-snapshot.js'
const M3 = '20261013000005-p1-canonical-payment-check.js'
const M3_OLD = '20261013000003-p1-canonical-payment-check.js'
const EXC01 = '20261011000001-add-reactivated-at-to-tenant-membership.js'

const B1 = batches.E2_BATCHES.B1.migrations
const B2 = batches.E2_BATCHES.B2.migrations
const B3 = batches.E2_BATCHES.B3.migrations
const B4 = batches.E2_BATCHES.B4.migrations
const B5 = batches.E2_BATCHES.B5.migrations
const B6 = batches.E2_BATCHES.B6.migrations
const B7 = batches.E2_BATCHES.B7.migrations
const B8 = batches.E2_BATCHES.B8.migrations
const B9 = batches.E2_BATCHES.B9.migrations
const B10 = batches.E2_BATCHES.B10.migrations
const B11 = batches.E2_BATCHES.B11.migrations
const B12 = batches.E2_BATCHES.B12.migrations
const B13 = batches.E2_BATCHES.B13.migrations
const B14 = batches.E2_BATCHES.B14.migrations
const B15 = batches.E2_BATCHES.B15.migrations
const B16 = batches.E2_BATCHES.B16.migrations
const B17 = batches.E2_BATCHES.B17.migrations
const B18 = batches.E2_BATCHES.B18.migrations
const B19 = batches.E2_BATCHES.B19.migrations
const B20 = batches.E2_BATCHES.B20.migrations
const B21 = batches.E2_BATCHES.B21.migrations
const B22 = batches.E2_BATCHES.B22.migrations
const B23 = batches.E2_BATCHES.B23.migrations
const B24 = batches.E2_BATCHES.B24.migrations
const B25 = batches.E2_BATCHES.B25.migrations
const B26 = batches.E2_BATCHES.B26.migrations
const B27 = batches.E2_BATCHES.B27.migrations
const B28 = batches.E2_BATCHES.B28.migrations
const B29 = batches.E2_BATCHES.B29.migrations
const B30 = batches.E2_BATCHES.B30.migrations
const B31 = batches.E2_BATCHES.B31.migrations
const B32 = batches.E2_BATCHES.B32.migrations
const B33 = batches.E2_BATCHES.B33.migrations
const B34 = batches.E2_BATCHES.B34.migrations
const B35 = batches.E2_BATCHES.B35.migrations
const B36 = batches.E2_BATCHES.B36.migrations
const B38 = batches.E2_BATCHES.B38.migrations
const B39 = batches.E2_BATCHES.B39.migrations
const B40 = batches.E2_BATCHES.B40.migrations
const B41 = batches.E2_BATCHES.B41.migrations
const B42 = batches.E2_BATCHES.B42.migrations
const B43 = batches.E2_BATCHES.B43.migrations
const B44 = batches.E2_BATCHES.B44.migrations
const B45 = batches.E2_BATCHES.B45.migrations
const B46 = batches.E2_BATCHES.B46.migrations
const B47 = batches.E2_BATCHES.B47.migrations
const B48 = batches.E2_BATCHES.B48.migrations
const B49 = batches.E2_BATCHES.B49.migrations
const B50 = batches.E2_BATCHES.B50.migrations
const B51 = batches.E2_BATCHES.B51.migrations
const B52 = batches.E2_BATCHES.B52.migrations
const ALL_E2 = [...B1, ...B2, ...B3, ...B4, ...B5, ...B6, ...B7, ...B8, ...B9, ...B10, ...B11, ...B12, ...B13, ...B14, ...B15, ...B16, ...B17, ...B18, ...B19, ...B20, ...B21, ...B22, ...B23, ...B24, ...B25, ...B26, ...B27, ...B28, ...B29, ...B30, ...B31, ...B32, ...B33, ...B34, ...B35, ...B36, ...B38, ...B39, ...B40, ...B41, ...B42, ...B43, ...B44, ...B45, ...B46, ...B47, ...B48, ...B49, ...B50, ...B51, ...B52]

// Production-like ledger after stamping: every non-E2 file recorded, plus
// whichever batches the scenario says have already run.
const ledgerWith = (...ran) => FILES.filter((f) => !ALL_E2.includes(f) || ran.flat().includes(f))
// The real contract with every open gate cleared — used only to prove the
// structural range checks independently of the governance gates.
const gatesCleared = () =>
  Object.fromEntries(Object.entries(batches.E2_BATCHES).map(([id, b]) => [id, { ...b, openGates: [] }]))
const withBatch = (id, patch) => ({ ...gatesCleared(), [id]: { ...gatesCleared()[id], ...patch } })

describe('D-08 E2 batch contract (Option C)', () => {
  test('exactly fifty-one batches, B1 → … → B36 → B38 → B39 → B40 → B41 → B42 → B43 → B44 → B45 → B46 → B47 → B48 → B49 → B50 → B51 → B52 (B37 unused)', () => {
    expect(batches.BATCH_ORDER).toEqual(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16', 'B17', 'B18', 'B19', 'B20', 'B21', 'B22', 'B23', 'B24', 'B25', 'B26', 'B27', 'B28', 'B29', 'B30', 'B31', 'B32', 'B33', 'B34', 'B35', 'B36', 'B38', 'B39', 'B40', 'B41', 'B42', 'B43', 'B44', 'B45', 'B46', 'B47', 'B48', 'B49', 'B50', 'B51', 'B52'])
    expect(Object.keys(batches.E2_BATCHES).sort()).toEqual(['B1', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16', 'B17', 'B18', 'B19', 'B2', 'B20', 'B21', 'B22', 'B23', 'B24', 'B25', 'B26', 'B27', 'B28', 'B29', 'B3', 'B30', 'B31', 'B32', 'B33', 'B34', 'B35', 'B36', 'B38', 'B39', 'B4', 'B40', 'B41', 'B42', 'B43', 'B44', 'B45', 'B46', 'B47', 'B48', 'B49', 'B5', 'B50', 'B51', 'B52', 'B6', 'B7', 'B8', 'B9'])
    expect(Object.isFrozen(batches.E2_BATCHES)).toBe(true)
    for (const id of batches.BATCH_ORDER) {
      expect(Object.isFrozen(batches.E2_BATCHES[id])).toBe(true)
      expect(Object.isFrozen(batches.E2_BATCHES[id].migrations)).toBe(true)
      expect(batches.validateBatchDefinition(batches.E2_BATCHES[id])).toEqual([])
    }
  })

  test('B1 is exactly the original 13 E2 migrations and still contains #12 (D-08-EXC-01)', () => {
    expect(B1).toEqual(ORIGINAL_E2_13)
    expect(batches.E2_BATCHES.B1.expectedCount).toBe(13)
    expect(B1).toContain(EXC01)
  })

  test('B2 is exactly P1 M1 + M2 + M5 and never includes M3', () => {
    expect(B2).toEqual([M1, M2, M5])
    expect(batches.E2_BATCHES.B2.expectedCount).toBe(3)
    expect(B2).not.toContain(M3)
  })

  test('B3 is exactly M3', () => {
    expect(B3).toEqual([M3])
    expect(batches.E2_BATCHES.B3.expectedCount).toBe(1)
  })

  test('B4 is the post-P1 additive schema batch', () => {
    expect(B4).toEqual([
      '20261016210748-add-stock-posted-to-goods-receipt.js',
      '20261023000001-harden-audit-log.js'
    ])
    expect(batches.E2_BATCHES.B4.expectedCount).toBe(2)
  })

  test('B5 is the DR-28 field-length widening', () => {
    expect(B5).toEqual(['20261024000001-dr28-widen-text-columns.js'])
    expect(batches.E2_BATCHES.B5.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B5.openGates).toEqual([])
  })

  test('B6 is the DR-28 minOrderQty number change', () => {
    expect(B6).toEqual(['20261025000001-dr28-min-order-qty-integer.js'])
    expect(batches.E2_BATCHES.B6.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B6.openGates).toEqual([])
  })

  test('B7 is the D-05 amendment A1 member phone/email per store', () => {
    expect(B7).toEqual(['20261031000001-member-phone-email-store-scoped.js'])
    expect(batches.E2_BATCHES.B7.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B7.openGates).toEqual([])
  })

  test('B8 is the payment method name on order and ledger', () => {
    expect(B8).toEqual(['20261101000001-payment-method-name.js'])
    expect(batches.E2_BATCHES.B8.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B8.openGates).toEqual([])
  })

  test('B9 is the open bill rounds', () => {
    expect(B9).toEqual(['20261101000002-order-rounds.js'])
    expect(batches.E2_BATCHES.B9.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B9.openGates).toEqual([])
  })

  test('B10 is the sales return restock choice', () => {
    expect(B10).toEqual(['20261101000003-sales-return-restock.js'])
    expect(batches.E2_BATCHES.B10.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B10.openGates).toEqual([])
  })

  test('B11 is the tenant-scoped promo campaigns', () => {
    expect(B11).toEqual(['20261103000001-promo-campaign-tenant.js'])
    expect(batches.E2_BATCHES.B11.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B11.openGates).toEqual([])
  })

  test('B12 is the department / ingredient category outlet scope', () => {
    expect(B12).toEqual(['20261106000001-master-data-store-scope.js'])
    expect(batches.E2_BATCHES.B12.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B12.openGates).toEqual([])
  })

  test('B13 is DR-15 no-PO receipts and the one-global-super-admin cleanup', () => {
    expect(B13).toEqual([
      '20261107000001-goods-receipt-no-purchase-order.js',
      '20261107000002-one-global-super-admin.js'
    ])
    expect(batches.E2_BATCHES.B13.expectedCount).toBe(2)
    expect(batches.E2_BATCHES.B13.openGates).toEqual([])
  })

  test('B14 is retail R1 sell by weight', () => {
    expect(B14).toEqual(['20261108000001-retail-r1-decimal-quantity.js'])
    expect(batches.E2_BATCHES.B14.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B14.openGates).toEqual([])
  })

  test('B15 is the paymentStatus split', () => {
    expect(B15).toEqual(['20261109000001-add-partial-payment-statuses.js'])
    expect(batches.E2_BATCHES.B15.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B15.openGates).toEqual([])
  })

  test('B16 is the shared laundry domain', () => {
    expect(B16).toEqual(['20261114000001-shared-laundry-domain.js'])
    expect(batches.E2_BATCHES.B16.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B16.openGates).toEqual([])
  })

  test('B17 is the owner hierarchy expand', () => {
    expect(B17).toEqual(['20261116000001-owner-hierarchy-expand.js'])
    expect(batches.E2_BATCHES.B17.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B17.openGates).toEqual([])
  })

  test('B18 is the one-ACTIVE-owner invariant', () => {
    expect(B18).toEqual(['20261118000001-unique-active-owner-per-tenant.js'])
    expect(batches.E2_BATCHES.B18.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B18.openGates).toEqual([])
  })

  test('B19 is the catalog tenant id', () => {
    expect(B19).toEqual(['20261119000001-product-tenant-id.js'])
    expect(batches.E2_BATCHES.B19.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B19.openGates).toEqual([])
  })

  test('B20 is the category + bundle tenant id', () => {
    expect(B20).toEqual(['20261119000002-category-bundle-tenant-id.js'])
    expect(batches.E2_BATCHES.B20.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B20.openGates).toEqual([])
  })

  test('B21 is the discount + member + member_tier tenant id', () => {
    expect(B21).toEqual(['20261119000003-promo-member-tenant-id.js'])
    expect(batches.E2_BATCHES.B21.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B21.openGates).toEqual([])
  })

  test('B22 is the money tables tenant id', () => {
    expect(B22).toEqual(['20261119000004-order-cash-tenant-id.js'])
    expect(batches.E2_BATCHES.B22.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B22.openGates).toEqual([])
  })

  test('B23 is the stock/supplier/accounting/roles/settings tenant id', () => {
    expect(B23).toEqual(['20261119000005-master-ledger-tenant-id.js'])
    expect(batches.E2_BATCHES.B23.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B23.openGates).toEqual([])
  })

  test('B24 is the document counter', () => {
    expect(B24).toEqual(['20261119000006-document-counter.js'])
    expect(batches.E2_BATCHES.B24.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B24.openGates).toEqual([])
  })

  test('B25 is the queue daily number', () => {
    expect(B25).toEqual(['20261119000007-queue-daily-number.js'])
    expect(batches.E2_BATCHES.B25.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B25.openGates).toEqual([])
  })

  test('B26 is the salon domain', () => {
    expect(B26).toEqual(['20261121000001-salon-domain.js'])
    expect(batches.E2_BATCHES.B26.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B26.openGates).toEqual([])
  })

  test('B27 is the store tenant CHECK', () => {
    expect(B27).toEqual(['20261124000001-store-tenant-check.js'])
    expect(batches.E2_BATCHES.B27.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B27.openGates).toEqual([])
  })

  test('B28 is the bakery domain', () => {
    expect(B28).toEqual(['20261125000001-bakery-domain.js'])
    expect(batches.E2_BATCHES.B28.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B28.openGates).toEqual([])
  })

  test('B29 is the waiter_request number widen', () => {
    expect(B29).toEqual(['20261129000001-waiter-request-number-length.js'])
    expect(batches.E2_BATCHES.B29.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B29.openGates).toEqual([])
  })

  test('B30 is the stock_history adjustment idempotency key', () => {
    expect(B30).toEqual(['20261207000001-stock-history-idempotency.js'])
    expect(batches.E2_BATCHES.B30.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B30.openGates).toEqual([])
  })

  test('B31 is the split_bill terminal status enum', () => {
    expect(B31).toEqual(['20261208000001-split-bill-status-mc1.js'])
    expect(batches.E2_BATCHES.B31.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B31.openGates).toEqual([])
  })

  test('B32 is the fractional bom_line.qty column', () => {
    expect(B32).toEqual(['20261208000002-bom-line-qty-decimal.js'])
    expect(batches.E2_BATCHES.B32.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B32.openGates).toEqual([])
  })

  test('B33 is the bakery pre-order cancellation actor column', () => {
    expect(B33).toEqual(['20261209000001-bakery-cancel-actor.js'])
    expect(batches.E2_BATCHES.B33.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B33.openGates).toEqual([])
  })

  test('B34 is the VC-01 G1 provisioning foundation (isDemo + idempotency)', () => {
    expect(B34).toEqual(['20261210000001-provisioning-foundation.js'])
    expect(batches.E2_BATCHES.B34.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B34.openGates).toEqual([])
  })

  test('B35 is the BA-05 expense payment idempotency column/index', () => {
    expect(B35).toEqual(['20261218000001-expense-payment-idempotency.js'])
    expect(batches.E2_BATCHES.B35.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B35.openGates).toEqual([])
  })

  test('B36 is the DR-33 tenant demo expiry column', () => {
    expect(B36).toEqual(['20261219000001-tenant-demo-expiry.js'])
    expect(batches.E2_BATCHES.B36.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B36.openGates).toEqual([])
  })

  test('B38 is the DR-34 tenant plan + module overrides', () => {
    expect(B38).toEqual(['20261221000001-tenant-modules.js'])
    expect(batches.E2_BATCHES.B38.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B38.openGates).toEqual([])
  })

  test('B39 is the CON-9A password link table', () => {
    expect(B39).toEqual(['20261223000001-owner-credential-link.js'])
    expect(batches.E2_BATCHES.B39.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B39.openGates).toEqual([])
  })

  test('B40 lets a tenant be registered without an outlet', () => {
    expect(B40).toEqual(['20261224000001-provision-without-outlet.js'])
    expect(batches.E2_BATCHES.B40.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B40.openGates).toEqual([])
  })

  test('B41 adds the owner PIN store of F&B / Retail outlets', () => {
    expect(B41).toEqual(['20261224000002-location-pos-settings.js'])
    expect(batches.E2_BATCHES.B41.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B41.openGates).toEqual([])
  })

  test('B42 adds user.mustChangePassword for CON-2 / G7', () => {
    expect(B42).toEqual(['20261225000001-user-must-change-credential.js'])
    expect(batches.E2_BATCHES.B42.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B42.openGates).toEqual([])
  })

  test('B43 is the Booking domain', () => {
    expect(B43).toEqual(['20261226000001-booking-domain.js'])
    expect(batches.E2_BATCHES.B43.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B43.openGates).toEqual([])
  })

  test('B44 widens the HPP snapshot to eight decimals', () => {
    expect(B44).toEqual(['20261227000001-hpp-snapshot-precision.js'])
    expect(batches.E2_BATCHES.B44.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B44.openGates).toEqual([])
  })

  test('B45 adds ingredient processing and the exact ingredient cost', () => {
    expect(B45).toEqual(['20261228000001-ingredient-processing.js'])
    expect(batches.E2_BATCHES.B45.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B45.openGates).toEqual([])
  })

  test('B46 adds the rupiah value of discarded ingredients', () => {
    expect(B46).toEqual(['20261229000001-stock-history-waste-value.js'])
    expect(batches.E2_BATCHES.B46.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B46.openGates).toEqual([])
  })

  test('B47 adds the consignment tables', () => {
    expect(B47).toEqual(['20261230000001-consignment.js'])
    expect(batches.E2_BATCHES.B47.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B47.openGates).toEqual([])
  })

  test('B48 lets a stock transfer carry ingredients', () => {
    expect(B48).toEqual(['20261231000001-stock-transfer-ingredient.js'])
    expect(batches.E2_BATCHES.B48.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B48.openGates).toEqual([])
  })

  test('B49 lets a sale be owed (store credit)', () => {
    expect(B49).toEqual(['20270101000001-store-credit-tender.js'])
    expect(batches.E2_BATCHES.B49.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B49.openGates).toEqual([])
  })

  test('B50 adds fixed assets and loans', () => {
    expect(B50).toEqual(['20270102000001-fixed-assets-and-loans.js'])
    expect(batches.E2_BATCHES.B50.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B50.openGates).toEqual([])
  })

  test('B51 adds the platform settings', () => {
    expect(B51).toEqual(['20270103000001-platform-setting.js'])
    expect(batches.E2_BATCHES.B51.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B51.openGates).toEqual([])
  })

  test('B52 adds the demo sign-ups', () => {
    expect(B52).toEqual(['20270104000001-demo-signup.js'])
    expect(batches.E2_BATCHES.B52.expectedCount).toBe(1)
    expect(batches.E2_BATCHES.B52.openGates).toEqual([])
  })

  test('ordering: M1 < M2 < M5 < M3 < B4 < B5 < B6 < B7 < B8 < B9 < B10 < B11 < B12 < B13 < B14 < B15 < B16 < B17 < B18 < B19 < B20 < B21 < B22 < B23 < B24 < B25 < B26 < B27 < B28 < B29 < B30 < B31 < B32 < B33 < B34 < B35 < B36 < B38 < B39 < B40 < B41 < B42 < B43 < B44 < B45 < B46 < B47 < B48 < B49 < B50 < B51 < B52 in filename (runner) order', () => {
    const order = [M1, M2, M5, M3, ...B4, ...B5, ...B6, ...B7, ...B8, ...B9, ...B10, ...B11, ...B12, ...B13, ...B14, ...B15, ...B16, ...B17, ...B18, ...B19, ...B20, ...B21, ...B22, ...B23, ...B24, ...B25, ...B26, ...B27, ...B28, ...B29, ...B30, ...B31, ...B32, ...B33, ...B34, ...B35, ...B36, ...B38, ...B39, ...B40, ...B41, ...B42, ...B43, ...B44, ...B45, ...B46, ...B47, ...B48, ...B49, ...B50, ...B51, ...B52]
    expect([...order].sort()).toEqual(order)
    const idx = order.map((m) => FILES.indexOf(m))
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })

  test('B1 … B52 cover the derived E2 inventory exactly, in runner order', () => {
    const staging = rules.readDispositionManifest(rules.STAGING_DISPOSITIONS_PATH).manifest
    const { e2 } = harness.deriveRehearsalSets({
      files: FILES,
      manifestNames: staging.migrations.map((r) => r.migration),
      fixtureLedgerNames: harness.fixtureLedgerNames(FILES)
    })
    expect(e2).toEqual(ALL_E2)
    expect(e2).toHaveLength(67)
  })

  test('M3 rename changed ordering only: old name gone, CHECK semantics intact', () => {
    expect(FILES).not.toContain(M3_OLD)
    const src = fs.readFileSync(path.join(MIGRATIONS_DIR, M3), 'utf8')
    expect(src).toMatch(/CHECK \("typePayment" IN/)
    expect(src).toMatch(/NOT VALID/)
    expect(src).toMatch(/'CASH', 'CARD', 'BANK_TRANSFER', 'E_WALLET', 'QRIS', 'POINTS', 'OTHER'/)
    const mig = require(path.join(MIGRATIONS_DIR, M3))
    expect(mig.CONSTRAINT_NAME).toBe('transaction_typepayment_canonical')
  })

  test('B1 gate DR-22 is resolved; B3 gate P1-CANONICAL-WRITES-VERIFIED is resolved; B2 and B4 have none', () => {
    expect(batches.E2_BATCHES.B1.openGates).toEqual([])
    expect(batches.E2_BATCHES.B2.openGates).toEqual([])
    expect(batches.E2_BATCHES.B3.openGates).toEqual([])
    expect(batches.E2_BATCHES.B4.openGates).toEqual([])
  })
})

describe('D-08 E2 batch evaluation (runner safety)', () => {
  test('bounded B1 executes only B1 (to = last B1 migration)', () => {
    const r = batches.evaluateBatch({ batchId: 'B1', files: FILES, metaNames: ledgerWith(), batches: gatesCleared() })
    expect(r.reasons).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.migrations).toEqual(ORIGINAL_E2_13)
    expect(r.to).toBe('20261012000001-d05-member-identity-uniqueness.js')
  })

  test('bounded B2 executes only M1/M2/M5 and stops before M3', () => {
    const r = batches.evaluateBatch({ batchId: 'B2', files: FILES, metaNames: ledgerWith(B1), batches: gatesCleared() })
    expect(r.ok).toBe(true)
    expect(r.migrations).toEqual([M1, M2, M5])
    expect(r.to).toBe(M5)
    expect(r.migrations).not.toContain(M3)
  })

  test('bounded B3 executes only M3', () => {
    const r = batches.evaluateBatch({ batchId: 'B3', files: FILES, metaNames: ledgerWith(B1, B2), batches: gatesCleared() })
    expect(r.ok).toBe(true)
    expect(r.migrations).toEqual([M3])
    expect(r.to).toBe(M3)
  })

  test('cannot cross a batch boundary: a later batch refuses while an earlier one is pending', () => {
    const b2 = batches.evaluateBatch({ batchId: 'B2', files: FILES, metaNames: ledgerWith(), batches: gatesCleared() })
    expect(b2.ok).toBe(false)
    expect(b2.reasons.join('\n')).toMatch(/outside batch B2 .*20260613000003-insert-default-roles\.js/)
    const b3 = batches.evaluateBatch({ batchId: 'B3', files: FILES, metaNames: ledgerWith(B1), batches: gatesCleared() })
    expect(b3.ok).toBe(false)
    expect(b3.reasons.join('\n')).toMatch(new RegExp(`outside batch B3 .*${M1.replace(/\./g, '\\.')}`))
  })

  test('non-contiguous range (unstamped migration inside the batch range) is refused', () => {
    // An unrecorded non-E2 migration that sorts inside B1 = unstamped ledger.
    const intruder = FILES.find((f) => f > B1[0] && f < B1[1] && !ALL_E2.includes(f))
    expect(intruder).toBeDefined()
    const meta = ledgerWith().filter((f) => f !== intruder)
    const r = batches.evaluateBatch({ batchId: 'B1', files: FILES, metaNames: meta, batches: gatesCleared() })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(new RegExp(`outside batch B1 .*${intruder.replace(/\./g, '\\.')}`))
  })

  test('a batch member already recorded (manual stamping / partial run) is refused', () => {
    const meta = [...ledgerWith(), EXC01]
    const r = batches.evaluateBatch({ batchId: 'B1', files: FILES, metaNames: meta, batches: gatesCleared() })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/already recorded in SequelizeMeta.*20261011000001/)
  })

  test('missing migration file is refused', () => {
    const files = FILES.filter((f) => f !== M2)
    const r = batches.evaluateBatch({ batchId: 'B2', files, metaNames: ledgerWith(B1), batches: gatesCleared() })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/missing migration file.*20261013000002/)
  })

  test('reversed range is refused', () => {
    const r = batches.evaluateBatch({
      batchId: 'B2',
      files: FILES,
      metaNames: ledgerWith(B1),
      batches: withBatch('B2', { migrations: [M5, M2, M1] })
    })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/strictly ascending/)
  })

  test('duplicate entries are refused', () => {
    const r = batches.evaluateBatch({
      batchId: 'B2',
      files: FILES,
      metaNames: ledgerWith(B1),
      batches: withBatch('B2', { migrations: [M1, M1, M5], expectedCount: 3 })
    })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/strictly ascending/)
  })

  test('unexpected migration count is refused', () => {
    const r = batches.evaluateBatch({
      batchId: 'B2',
      files: FILES,
      metaNames: ledgerWith(B1),
      batches: withBatch('B2', { expectedCount: 4 })
    })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/expected 4 migrations, contract lists 3/)
  })

  test('unknown batch id is refused', () => {
    const r = batches.evaluateBatch({ batchId: 'B99', files: FILES, metaNames: ledgerWith() })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/unknown batch "B99"/)
  })

  test('B1 is governance-eligible now that DR-22 is resolved (real contract)', () => {
    const r = batches.evaluateBatch({ batchId: 'B1', files: FILES, metaNames: ledgerWith() })
    expect(r.ok).toBe(true)
    expect(r.reasons.join('\n')).not.toMatch(/open governance gate DR-22/)
    expect(r.migrations).toEqual(ORIGINAL_E2_13)
  })

  test('an unknown open gate still refuses (gate enforcement intact)', () => {
    const r = batches.evaluateBatch({
      batchId: 'B1',
      files: FILES,
      metaNames: ledgerWith(),
      batches: withBatch('B1', { openGates: [{ id: 'DR-22', reason: 'regression probe' }] })
    })
    expect(r.ok).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/open governance gate DR-22/)
  })

  test('B3 evaluates clean now that P1 canonical writes are verified (real contract)', () => {
    const r = batches.evaluateBatch({ batchId: 'B3', files: FILES, metaNames: ledgerWith(B1, B2) })
    expect(r.reasons).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.migrations).toEqual([M3])
    expect(r.to).toBe(M3)
  })

  test('B2 has no code gate but still requires B1 recorded first (real contract)', () => {
    expect(batches.evaluateBatch({ batchId: 'B2', files: FILES, metaNames: ledgerWith(B1) }).ok).toBe(true)
    expect(batches.evaluateBatch({ batchId: 'B2', files: FILES, metaNames: ledgerWith() }).ok).toBe(false)
  })

  test('pendingBatchMembers lists every pending E2 member by batch', () => {
    const pending = batches.pendingBatchMembers({ files: FILES, metaNames: ledgerWith(B1) })
    expect(pending.map((p) => p.migration)).toEqual([M1, M2, M5, M3, ...B4, ...B5, ...B6, ...B7, ...B8, ...B9, ...B10, ...B11, ...B12, ...B13, ...B14, ...B15, ...B16, ...B17, ...B18, ...B19, ...B20, ...B21, ...B22, ...B23, ...B24, ...B25, ...B26, ...B27, ...B28, ...B29, ...B30, ...B31, ...B32, ...B33, ...B34, ...B35, ...B36, ...B38, ...B39, ...B40, ...B41, ...B42, ...B43, ...B44, ...B45, ...B46, ...B47, ...B48, ...B49, ...B50, ...B51, ...B52])
    expect(pending.map((p) => p.batch)).toEqual(['B2', 'B2', 'B2', 'B3', 'B4', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B13', 'B14', 'B15', 'B16', 'B17', 'B18', 'B19', 'B20', 'B21', 'B22', 'B23', 'B24', 'B25', 'B26', 'B27', 'B28', 'B29', 'B30', 'B31', 'B32', 'B33', 'B34', 'B35', 'B36', 'B38', 'B39', 'B40', 'B41', 'B42', 'B43', 'B44', 'B45', 'B46', 'B47', 'B48', 'B49', 'B50', 'B51', 'B52'])
    expect(batches.pendingBatchMembers({ files: FILES, metaNames: ledgerWith(B1, B2, B3, B4, B5, B6, B7, B8, B9, B10, B11, B12, B13, B14, B15, B16, B17, B18, B19, B20, B21, B22, B23, B24, B25, B26, B27, B28, B29, B30, B31, B32, B33, B34, B35, B36, B38, B39, B40, B41, B42, B43, B44, B45, B46, B47, B48, B49, B50, B51, B52) })).toEqual([])
  })

  test('post-run verification accepts exactly the batch and flags anything else', () => {
    const before = ledgerWith(B1)
    expect(batches.verifyBatchRecorded({ migrations: B2, before, after: [...before, ...B2] }).ok).toBe(true)
    const extra = batches.verifyBatchRecorded({ migrations: B2, before, after: [...before, ...B2, M3] })
    expect(extra.ok).toBe(false)
    expect(extra.unexpected).toEqual([M3])
    const partial = batches.verifyBatchRecorded({ migrations: B2, before, after: [...before, M1] })
    expect(partial.ok).toBe(false)
    expect(partial.missing).toEqual([M2, M5])
  })
})

describe('D-08-EXC-01 interaction', () => {
  test('#12 is unchanged and keeps its existing-column guard (no-op when the column exists)', async () => {
    const mig = require(path.join(MIGRATIONS_DIR, EXC01))
    const addColumn = jest.fn()
    const qi = {
      addColumn,
      sequelize: {
        query: jest.fn(async (sql) => {
          if (/to_regclass/.test(sql)) return [[{ exists: true }]]
          if (/information_schema\.columns/.test(sql)) {
            return [['id', 'userId', 'tenantId', 'role', 'status', 'createdAt', 'updatedAt', 'deletedAt', 'reactivatedAt'].map((column_name) => ({ column_name }))]
          }
          throw new Error(`unexpected SQL: ${sql}`)
        })
      }
    }
    await mig.up(qi, require('sequelize'))
    expect(addColumn).not.toHaveBeenCalled()
  })

  test('the batch contract and runner never write SequelizeMeta themselves', () => {
    for (const f of ['scripts/migration-batches.js', 'scripts/run-migrations.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
      expect(src).not.toMatch(/INSERT\s+INTO\s+"?SequelizeMeta/i)
      expect(src).not.toMatch(/(UPDATE|DELETE\s+FROM)\s+"?SequelizeMeta/i)
      expect(src).not.toMatch(/bulkInsert\(\s*['"]SequelizeMeta/)
    }
  })
})

describe('D-08 batched runner (npm run migrate -- --batch)', () => {
  const okPreflight = (state) => ({
    resolveEnv: preflight.resolveEnv,
    report: () => {},
    runPreflight: jest.fn(async ({ env }) => ({ env, ok: true, applicable: true, reasons: [], ...state }))
  })
  let errSpy
  let logSpy
  beforeEach(() => {
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    errSpy.mockRestore()
    logSpy.mockRestore()
  })

  test('--batch B2 spawns sequelize-cli bounded to M5 and verifies the ledger afterwards', async () => {
    const before = ledgerWith(B1)
    const spawn = jest.fn(() => ({ status: 0 }))
    const readMeta = jest.fn(async () => [...before, ...B2])
    const code = await runner.main({
      argv: ['--env', 'production', '--batch', 'B2'],
      preflight: okPreflight({ files: FILES, metaNames: before }),
      spawn,
      readMeta
    })
    expect(code).toBe(0)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledWith('production', { to: M5 })
    expect(readMeta).toHaveBeenCalledWith('production')
  })

  test('post-run ledger mismatch fails the run (exit 1)', async () => {
    const before = ledgerWith(B1)
    const code = await runner.main({
      argv: ['--env=production', '--batch=B2'],
      preflight: okPreflight({ files: FILES, metaNames: before }),
      spawn: () => ({ status: 0 }),
      readMeta: async () => [...before, ...B2, M3]
    })
    expect(code).toBe(1)
    expect(errSpy.mock.calls.flat().join('\n')).toMatch(/POST-RUN LEDGER MISMATCH/)
  })

  test('runner failure status is propagated and the partial ledger is reported', async () => {
    const before = ledgerWith(B1)
    const code = await runner.main({
      argv: ['--env', 'production', '--batch', 'B2'],
      preflight: okPreflight({ files: FILES, metaNames: before }),
      spawn: () => ({ status: 7 }),
      readMeta: async () => [...before, M1]
    })
    expect(code).toBe(7)
    expect(errSpy.mock.calls.flat().join('\n')).toMatch(/recorded before failure.*20261013000001/)
  })

  test('preflight refusal still blocks a batched run (D-08 preflight stays authoritative)', async () => {
    const spawn = jest.fn()
    const pf = {
      resolveEnv: preflight.resolveEnv,
      report: () => {},
      runPreflight: jest.fn(async ({ env }) => ({ env, ok: false, applicable: true, reasons: ['dispositions not stamped'] }))
    }
    const code = await runner.main({ argv: ['--env', 'production', '--batch', 'B2'], preflight: pf, spawn, readMeta: jest.fn() })
    expect(code).toBe(1)
    expect(spawn).not.toHaveBeenCalled()
  })

  test('B3 proceeds past gate evaluation now that the gate is cleared (B1 gate resolved)', async () => {
    // B3 runs through its execution guards (run lock, session probe, M3
    // state checks); all are injected so no database is touched.
    const guard = batches.BATCH_SESSION_GUARDS.B3
    const m3Row = {
      schema: 'public',
      table: 'transaction',
      contype: 'c',
      convalidated: false,
      columns: ['typePayment'],
      def:
        'CHECK ((("typePayment")::text = ANY ((ARRAY[' +
        batches.M3_CONSTRAINT.values.map((v) => `'${v}'::character varying`).join(', ') +
        '])::text[]))) NOT VALID'
    }
    const column = { relation: 'public.transaction', relkind: 'r', matches: 1, notNull: true }
    const states = [{ constraints: [], ledgerCount: 0, column }, { constraints: [m3Row], ledgerCount: 1, column }]
    const spawn = jest.fn(() => ({ status: 0 }))
    const metas = [ledgerWith(B1, B2), [...ledgerWith(B1, B2), M3]]
    const readMeta = jest.fn(async () => metas.shift())
    const code = await runner.main({
      argv: ['--env', 'production', '--batch', 'B3'],
      preflight: okPreflight({ files: FILES, metaNames: ledgerWith(B1, B2) }),
      spawn,
      readMeta,
      acquireRunLock: async () => ({ acquired: true, stillHeld: async () => ({ held: true }), release: async () => {} }),
      probeSession: async () => ({ lockTimeoutMs: guard.lockTimeoutMs, statementTimeoutMs: guard.statementTimeoutMs, applicationName: guard.applicationName }),
      readBatchState: async () => states.shift()
    })
    expect(code).toBe(0)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledWith('production', { to: M3, childEnv: batches.sessionEnv(guard) })
    expect(readMeta).toHaveBeenCalledWith('production')
  })

  test('B2 refused while B1 is pending (cannot run past a batch boundary)', async () => {
    const spawn = jest.fn()
    const code = await runner.main({
      argv: ['--env', 'production', '--batch', 'B2'],
      preflight: okPreflight({ files: FILES, metaNames: ledgerWith() }),
      spawn,
      readMeta: jest.fn()
    })
    expect(code).toBe(1)
    expect(spawn).not.toHaveBeenCalled()
  })

  test('unbatched run in a governed environment is refused while any batch member is pending', async () => {
    const spawn = jest.fn()
    const code = await runner.main({
      argv: ['--env', 'production'],
      preflight: okPreflight({ files: FILES, metaNames: ledgerWith(B1) }),
      spawn
    })
    expect(code).toBe(1)
    expect(spawn).not.toHaveBeenCalled()
    expect(errSpy.mock.calls.flat().join('\n')).toMatch(/requires --batch.*B2.*B3/)
  })

  test('unbatched run in a governed environment fails closed when ledger state is not supplied', async () => {
    const spawn = jest.fn()
    const code = await runner.main({ argv: ['--env', 'production'], preflight: okPreflight({}), spawn })
    expect(code).toBe(1)
    expect(spawn).not.toHaveBeenCalled()
  })

  test('--batch is refused for a non-governed (local) environment', async () => {
    const spawn = jest.fn()
    const pf = {
      resolveEnv: preflight.resolveEnv,
      report: () => {},
      runPreflight: jest.fn(async ({ env }) => ({ env, ok: true, applicable: false, reasons: [], files: FILES }))
    }
    const code = await runner.main({ argv: ['--env', 'development', '--batch', 'B2'], preflight: pf, spawn, readMeta: jest.fn() })
    expect(code).toBe(1)
    expect(spawn).not.toHaveBeenCalled()
  })

  test('malformed or unknown --batch is refused before preflight; raw --to stays refused', async () => {
    for (const argv of [['--batch'], ['--batch', 'B99'], ['--batch=b2'], ['--batch', 'B1', '--batch', 'B2'], ['--to', M5], ['--batch', 'B2', '--to', M3]]) {
      const spawn = jest.fn()
      const pf = okPreflight({ files: FILES, metaNames: ledgerWith(B1) })
      const code = await runner.main({ argv, preflight: pf, spawn, readMeta: jest.fn() })
      expect(code).toBe(1)
      expect(pf.runPreflight).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
    }
  })
})
