'use strict'

/**
 * D-08 E2 Option C — bounded migration batch contract.
 *
 * The E2 inventory (migrations meant to run through the normal runner; see
 * db/migration-dispositions/README.md) is executed in separately approved,
 * contiguous batches instead of one unbounded `db:migrate`:
 *
 *   B1  the original 13 E2 migrations (includes 20261011000001, whose effect
 *       already exists in production via D-08-EXC-01; its guard makes it a
 *       no-op and the runner records it normally)
 *   B2  P1 foundation: M1 attribution, M2 linkage FKs, M5 close snapshot
 *   B3  M3 canonical typePayment CHECK — only after P1 code is live and
 *       canonical payment writes are verified (a5deb07 writes non-canonical
 *       values such as 'cash', which the CHECK would refuse)
 *
 * Record: docs/superpowers/evidence/d08-e2-batch-contract-record.md.
 *
 * This module is a pure decision. It never connects to a database and never
 * writes SequelizeMeta; scripts/run-migrations.js consumes it after the D-08
 * preflight (scripts/check-migration-preflight.js) has passed. Batch members
 * are exact filenames — there is no free-form range and no arbitrary
 * filename execution.
 *
 * openGates are governance gates the runner refuses on. Clearing one is a
 * reviewed change to this file that cites the decision/evidence; existing in
 * the repository never approves a batch for execution on its own.
 */

const deepFreeze = (batch) =>
  Object.freeze({
    ...batch,
    migrations: Object.freeze([...batch.migrations]),
    openGates: Object.freeze(batch.openGates.map((g) => Object.freeze({ ...g })))
  })

const E2_BATCHES = Object.freeze({
  B1: deepFreeze({
    id: 'B1',
    title: 'Original E2 #1–#13',
    expectedCount: 13,
    migrations: [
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
    ],
    // DR-22: RESOLVED 2026-10-07 by Product Owner CONDITIONAL AUTHORIZATION
    // (docs/superpowers/evidence/dr22-conditional-authorization-record.md;
    // intent dr22-condition1-intent-record-2026-10-07.md; role-state
    // dr22-condition-recapture-2026-10-07T18-14-37Z.md). Gate clearance makes
    // B1 governance-eligible only: B1 execution still needs its own explicit
    // approval plus, per the D-08 record and RELEASING.md, an execution-time
    // restore point and fresh read-only preconditions.
    openGates: []
  }),
  B2: deepFreeze({
    id: 'B2',
    title: 'P1 foundation: M1 + M2 + M5',
    expectedCount: 3,
    migrations: [
      '20261013000001-p1-transaction-attribution.js',
      '20261013000002-p1-transaction-linkage-fks.js',
      '20261013000004-p1-register-close-snapshot.js'
    ],
    openGates: []
  }),
  B3: deepFreeze({
    id: 'B3',
    title: 'P1 M3 canonical payment CHECK',
    expectedCount: 1,
    migrations: ['20261013000005-p1-canonical-payment-check.js'],
    // P1-CANONICAL-WRITES-VERIFIED: RESOLVED 2026-10-08 by formal gate
    // review (docs/superpowers/evidence/d08-b3-gate-review-record.md:
    // P1 canonical build f80ef8e live in production; CASH order #26 /
    // E_WALLET order #27 persisted canonically with reconciled side
    // effects; 154 green automated tests). Gate clearance makes B3
    // governance-eligible only: execution still needs its own explicit
    // authorization plus, per the D-08 record and RELEASING.md, an
    // execution-time restore point and fresh read-only preconditions.
    openGates: []
  }),
  B4: deepFreeze({
    id: 'B4',
    title: 'post-P1 additive schema hardening',
    expectedCount: 2,
    migrations: [
      '20261016210748-add-stock-posted-to-goods-receipt.js',
      '20261023000001-harden-audit-log.js'
    ],
    // Two schema-only additive migrations: the stockPosted flag (guarded
    // add-if-missing BOOLEAN, default TRUE preserves post-at-create
    // accounting) and the auditLog DB backstop (tenantId backfill + FK +
    // append-only triggers). Both replay safely. No governance gate: no
    // business-data decision and no destructive rewrite.
    openGates: []
  }),
  B5: deepFreeze({
    id: 'B5',
    title: 'DR-28 field-length widening',
    expectedCount: 1,
    migrations: ['20261024000001-dr28-widen-text-columns.js'],
    // BA DR-28 step 4: widen tenant.name, table.area, stock_transfer.reason
    // and the URL/image/path columns to the field-length standard. Widening
    // a VARCHAR is catalog-only; nothing is narrowed or rewritten, and the
    // migration replays safely. No governance gate: the decision is DR-28
    // (product owner, 2026-10-24) and no business data changes.
    openGates: []
  }),
  B6: deepFreeze({
    id: 'B6',
    title: 'DR-28 minOrderQty as a whole number',
    expectedCount: 1,
    migrations: ['20261025000001-dr28-min-order-qty-integer.js'],
    // BA DR-28 decision 4: supplier_product.minOrderQty VARCHAR(50) ->
    // INTEGER. Fails closed before any DDL when a value is not digits only
    // (nothing is guessed or rewritten); replays safely. No governance gate:
    // the decision is DR-28 (product owner, 2026-10-24).
    openGates: []
  }),
  B7: deepFreeze({
    id: 'B7',
    title: 'D-05 amendment A1: member phone/email unique per store',
    expectedCount: 1,
    migrations: ['20261031000001-member-phone-email-store-scoped.js'],
    // D-05 amendment A1 (product owner, 2026-10-31; record
    // docs/superpowers/evidence/d05-member-identity-contract.md §7): the
    // global phone/email unique indexes become per store bucket, like names.
    // up only relaxes uniqueness, so existing rows always satisfy it and no
    // data is rewritten; down aborts before any DDL when rows now share a
    // phone or email across stores. No governance gate.
    openGates: []
  }),
  B8: deepFreeze({
    id: 'B8',
    title: 'E2E audit #6: payment method name on order and ledger',
    expectedCount: 1,
    migrations: ['20261101000001-payment-method-name.js'],
    // Product owner, 2026-11-01: a payment records the store payment type's
    // name ("GoPay", "Debit BCA") next to its canonical tender. up adds two
    // nullable columns (add-if-missing) and rewrites nothing; down stops
    // before any DDL while a row holds a name. No governance gate. The BE
    // code reads these columns, so B8 must be recorded before it deploys.
    openGates: []
  }),
  B9: deepFreeze({
    id: 'B9',
    title: 'E2E audit #8: open bill rounds',
    expectedCount: 1,
    migrations: ['20261101000002-order-rounds.js'],
    // Product owner, 2026-11-01: items are added to an unpaid order in
    // rounds. up creates order_round (unique order + idempotencyKey) and the
    // nullable order_item.roundId, add-if-missing, rewriting nothing; down
    // stops before any DDL while a round exists. No governance gate. The BE
    // reads order_item.roundId, so B9 must be recorded before it deploys.
    openGates: []
  }),
  B10: deepFreeze({
    id: 'B10',
    title: 'Sales return restock choice',
    expectedCount: 1,
    migrations: ['20261101000003-sales-return-restock.js'],
    // Product owner, 2026-11-01: a return states whether the goods go back
    // into stock. up adds sales_return.restock BOOLEAN NOT NULL DEFAULT TRUE
    // (add-if-missing; every existing return was restocked, so nothing is
    // rewritten); down stops before any DDL while a return is recorded as not
    // restocked. No governance gate. The BE code reads the column, so B10
    // must be recorded before it deploys.
    openGates: []
  }),
  B11: deepFreeze({
    id: 'B11',
    title: 'Tenant-scoped promo campaigns',
    expectedCount: 1,
    migrations: ['20261103000001-promo-campaign-tenant.js'],
    // PGA-03 / ADR-02 (product owner, 2026-11-03): up adds
    // promo_campaign.tenantId (nullable FK tenant + index, add-if-missing)
    // and fills NULL rows from the campaign's outlets (one tenant only),
    // else from its creator's outlet; anything else stays NULL, which the
    // code treats as tenant-less (never applied to a tenanted outlet).
    // Replays safely; down drops the index and column. No governance gate.
    // The BE code reads the column, so B11 must be recorded before it deploys.
    openGates: []
  }),
  B12: deepFreeze({
    id: 'B12',
    title: 'Department and ingredient category outlet scope',
    expectedCount: 1,
    migrations: ['20261106000001-master-data-store-scope.js'],
    // Wave 4 by-id sweep (product owner, 2026-11-05: shared master data is
    // per tenant): up adds nullable department.store and
    // ingredient_category.store (FK location, ON DELETE SET NULL) + index,
    // add-if-missing. Existing rows stay NULL = shared defaults; nothing is
    // rewritten. down stops before any DDL while a row belongs to an outlet.
    // No governance gate. The BE code reads the columns, so B12 must be
    // recorded before it deploys.
    openGates: []
  }),
  B13: deepFreeze({
    id: 'B13',
    title: 'Direct ingredient goods receipt + one global super admin',
    expectedCount: 2,
    migrations: [
      '20261107000001-goods-receipt-no-purchase-order.js',
      '20261107000002-one-global-super-admin.js'
    ],
    // DR-15 (product owner, 2026-11-07): a goods receipt may be recorded
    // without a purchase order for direct ingredient deliveries. up drops
    // the purchaseOrderId NOT NULL constraint and adds the store-scoped
    // no-PO idempotency index; down refuses to restore NOT NULL while
    // no-PO rows exist. The same decision keeps one platform-wide
    // super_admin: the second migration retires extra NULL-store
    // super_admins and never touches store-bound ones. Both replay safely.
    openGates: []
  }),
  B14: deepFreeze({
    id: 'B14',
    title: 'Retail R1: sell by weight (decimal quantities)',
    expectedCount: 1,
    migrations: ['20261108000001-retail-r1-decimal-quantity.js'],
    // Retail R1 (product owner, 2026-11-08): up adds product.allowDecimalQty
    // (default false) and widens the sale / return / sales-report quantity
    // columns to NUMERIC; whole numbers convert exactly and nothing else is
    // rewritten. down refuses while any fractional quantity exists. The BE
    // code writes the new column, so B14 must be recorded before it deploys.
    openGates: []
  }),
  B15: deepFreeze({
    id: 'B15',
    title: 'P3: split partially paid / partially refunded payment status',
    expectedCount: 1,
    migrations: ['20261109000001-add-partial-payment-statuses.js'],
    // Product-grade audit P3 (2026-11-09): adds the two precise enum labels
    // to order.paymentStatus. 'partial' stays readable for historical rows.
    // The BE code writes the new labels, so B15 must be recorded before it
    // deploys.
    openGates: []
  }),
  B16: deepFreeze({
    id: 'B16',
    title: 'Shared laundry domain (laundry order, turnaround, outlet businessType)',
    expectedCount: 1,
    migrations: ['20261114000001-shared-laundry-domain.js'],
    // Laundry vertical (product owner, 2026-11-14). Guarded add-if-missing
    // DDL: location.businessType (default 'fnb') + laundrySettings,
    // laundry_order / laundry_status_history / laundry_turnaround, and the
    // order_item service snapshot. Merged without a batch and recorded on
    // production by an unbatched run on 2026-11-15 (SequelizeMeta 255);
    // this batch only makes the inventory explicit for the D-08 tooling.
    openGates: []
  }),
  B17: deepFreeze({
    id: 'B17',
    title: 'Owner hierarchy expand: tenant.ownerId/businessType + platform_admin',
    expectedCount: 1,
    migrations: ['20261116000001-owner-hierarchy-expand.js'],
    // Owner -> tenant -> outlet hierarchy, phase 1 (spec 2026-11-16, BE audit
    // FIXING-PLAN W2-a). Additive only: two nullable tenant columns (ownerId
    // FK user ON DELETE SET NULL, businessType), ix_tenant_owner, and the
    // platform_admin grant table with uq_platform_admin_user. Guarded and
    // replay-safe; existing rows are never rewritten. The tenant model reads
    // the new columns, so B17 must be recorded before this code deploys.
    openGates: []
  }),
  B18: deepFreeze({
    id: 'B18',
    title: 'Owner hierarchy invariant: one ACTIVE owner per tenant',
    expectedCount: 1,
    migrations: ['20261118000001-unique-active-owner-per-tenant.js'],
    // FIXING-PLAN W2-c (BE audit P1-6): partial unique index on
    // tenant_membership("tenantId") WHERE role = 'owner' AND status = 'ACTIVE'
    // AND deletedAt IS NULL. Refuses (no DDL) when a tenant already has more
    // than one ACTIVE owner; legacy tenant_admin rows are not constrained.
    // No code reads it; run it before or after the deploy.
    openGates: []
  }),
  B19: deepFreeze({
    id: 'B19',
    title: 'W3-1 catalog: product.tenantId + SKU unique per tenant',
    expectedCount: 1,
    migrations: ['20261119000001-product-tenant-id.js'],
    // FIXING-PLAN W3-1 (BE audit S-04/S-05): nullable product.tenantId (FK
    // tenant, RESTRICT) + index, backfilled only where every live outlet of a
    // product belongs to exactly one tenant; product_sku_key (global) becomes
    // uq_product_tenant_sku + uq_product_tenantless_sku. The product model
    // reads tenantId, so B19 must be recorded before this code deploys.
    openGates: []
  }),
  B20: deepFreeze({
    id: 'B20',
    title: 'W3-2 catalog: category + product_bundle tenantId, bundle SKU unique per tenant',
    expectedCount: 1,
    migrations: ['20261119000002-category-bundle-tenant-id.js'],
    // FIXING-PLAN W3-2 (BE audit S-04/S-05): nullable category.tenantId and
    // product_bundle.tenantId (FK tenant, RESTRICT) + indexes, backfilled only
    // where every outlet of a row belongs to exactly one tenant;
    // product_bundle_sku_key + duplicate product_bundle_sku become
    // uq_product_bundle_tenant_sku + uq_product_bundle_tenantless_sku. Both
    // models read tenantId, so B20 must be recorded before this code deploys.
    openGates: []
  }),
  B21: deepFreeze({
    id: 'B21',
    title: 'W3-3 promo/member: discount + member + member_tier tenantId, discount code unique per tenant',
    expectedCount: 1,
    migrations: ['20261119000003-promo-member-tenant-id.js'],
    // FIXING-PLAN W3-3 (BE audit S-04/S-05): nullable tenantId (FK tenant,
    // RESTRICT) + index on discount, member and member_tier, backfilled from
    // location.tenantId of the row's store; discount_code_key (global) becomes
    // uq_discount_tenant_code + uq_discount_tenantless_code. The models read
    // tenantId, so B21 must be recorded before this code deploys.
    openGates: []
  }),
  B22: deepFreeze({
    id: 'B22',
    title: 'W3-4 money: order, transaction, shift, cash_register, cash_movement, expense tenantId',
    expectedCount: 1,
    migrations: ['20261119000004-order-cash-tenant-id.js'],
    // FIXING-PLAN W3-4 (BE audit S-04): nullable tenantId (FK tenant,
    // RESTRICT) + index on the six money tables, backfilled from the row's
    // store (transaction: from its order). The models read tenantId, so B22
    // must be recorded before this code deploys.
    openGates: []
  }),
  B23: deepFreeze({
    id: 'B23',
    title: 'W3-5 stock/supplier/accounting/roles/settings tenantId (11 tables)',
    expectedCount: 1,
    migrations: ['20261119000005-master-ledger-tenant-id.js'],
    // FIXING-PLAN W3-5 (BE audit S-04): nullable tenantId (FK tenant,
    // RESTRICT) + index on stock_history, supplier, ingredient,
    // ingredient_category, account, journal_entry, role, position,
    // department, type_payment, tax_config; backfilled from store (supplier:
    // single-tenant outlet set). The models read tenantId, so B23 must be
    // recorded before this code deploys.
    openGates: []
  }),
  B24: deepFreeze({
    id: 'B24',
    title: 'W3-6 document numbers: document_counter (per outlet, type, business day)',
    expectedCount: 1,
    migrations: ['20261119000006-document-counter.js'],
    // FIXING-PLAN W3-6 (BE audit S-06, K8): additive table backing
    // utils/documentNumber. Every order / return / transfer / request /
    // delivery / trip / PO write upserts it, so B24 must be recorded before
    // this code deploys.
    openGates: []
  }),
  B25: deepFreeze({
    id: 'B25',
    title: 'W3-6b queue numbers: per outlet per business day (storeId, businessDate)',
    expectedCount: 1,
    migrations: ['20261119000007-queue-daily-number.js'],
    // FIXING-PLAN W3-6b (BE audit S-06, K8): queue."storeId" +
    // queue."businessDate" (backfilled from store / checkedInAt on the
    // outlet calendar); queue_queue_number (global UNIQUE) becomes
    // uq_queue_store_day_number. The queue model reads both columns, so B25
    // must be recorded before this code deploys.
    openGates: []
  }),
  B26: deepFreeze({
    id: 'B26',
    title: 'Salon S1-a: salon_* tables (double-booking EXCLUDE gist), order_item.staffId, salon settings',
    expectedCount: 1,
    migrations: ['20261121000001-salon-domain.js'],
    // Salon vertical S1-a (SALON-BARBERSHOP-PLAN §3.1, SALON-BA DR-SLN-05/07):
    // btree_gist + ten salon_* tables (tenantId NOT NULL), the staff
    // exclusion constraint, the immutable commission ledger trigger, and
    // nullable tenant/location.salonSettings, order_item.staffId,
    // attendance/shift_swap.idempotencyKey. order_item, location, tenant,
    // attendance and shift_swap models read the new columns, so B26 must be
    // recorded before this code deploys.
    openGates: []
  }),
  B27: deepFreeze({
    id: 'B27',
    title: 'W3-z Z3: CHECK (store IS NULL OR tenantId IS NOT NULL) on 18 outlet-owned tables',
    expectedCount: 1,
    migrations: ['20261124000001-store-tenant-check.js'],
    // FIXING-PLAN W3-z / Z3 (BE audit README): backfill from location, then
    // fail closed when a row of an outlet without a tenant remains, else
    // ck_<table>_store_tenant NOT VALID + VALIDATE. No model reads anything
    // new, and Z2 already refuses those writes, so B27 may run before or
    // after the deploy; run it BEFORE the merge so the CHECK is in place.
    openGates: []
  }),
  B28: deepFreeze({
    id: 'B28',
    title: 'Bakery pre-orders: bakery_order + bakery_status_history, tenant.bakerySettings',
    expectedCount: 1,
    migrations: ['20261125000001-bakery-domain.js'],
    // FE-BAKERY-App /bakery/* (pre-order = POS order + bakery_order view,
    // like laundry_order). The tenant model reads bakerySettings, so B28
    // must be recorded before this code deploys: run it BEFORE the merge.
    openGates: []
  }),
  B29: deepFreeze({
    id: 'B29',
    title: 'waiter_request.requestNumber VARCHAR(20) -> VARCHAR(40)',
    expectedCount: 1,
    migrations: ['20261129000001-waiter-request-number-length.js'],
    // WR-<storeId>-<yymmdd>-<seq> overflowed VARCHAR(20) once a store id had
    // 6 digits (400 VALUE_TOO_LONG on waiter requests). Catalog-only widen,
    // replay-safe, down() no-op. The model declares STRING(40) but Sequelize
    // does not enforce lengths, so B29 may run before or after the deploy;
    // run it BEFORE the merge like every batch.
    openGates: []
  }),
  B30: deepFreeze({
    id: 'B30',
    title: 'stock_history.idempotencyKey (manual adjustment retry safety)',
    expectedCount: 1,
    migrations: ['20261207000001-stock-history-idempotency.js'],
    // G-13: POST /pos/adjust and PUT /ingredient/adjust-stock/:id carry a
    // client idempotencyKey so a retry replays instead of moving stock twice.
    // Nullable column + partial unique index (store, key); additive and
    // replay-safe (down() drops both). The model reads the column on every
    // stock_history query, so run B30 BEFORE the merge.
    openGates: []
  }),
  B31: deepFreeze({
    id: 'B31',
    title: 'split_bill.status terminal labels (cancelled/superseded/voided)',
    expectedCount: 1,
    migrations: ['20261208000001-split-bill-status-mc1.js'],
    // G-10 (migration contract MC-1, DR-23 §C/§E): retired splits keep a
    // durable terminal status instead of a soft delete. Enum-only growth
    // (ALTER TYPE ADD VALUE IF NOT EXISTS); existing rows untouched and
    // replay-safe (down() no-op). The model declares the new labels and the
    // controller writes them, so run B31 BEFORE the merge.
    openGates: []
  }),
  B32: deepFreeze({
    id: 'B32',
    title: 'bom_line.qty INTEGER -> DECIMAL(10,4) (fractional recipe quantities)',
    expectedCount: 1,
    migrations: ['20261208000002-bom-line-qty-decimal.js'],
    // G-12 (audit P-2, BRD HPP): a recipe line may use a fraction (0.5 g,
    // 1.25 ml). The column widens to the same DECIMAL(10,4) convention as
    // stock/goods receipt; down() refuses if a fractional value would be
    // lost. Widening is a no-op once numeric and the model reads DECIMAL, so
    // run B32 BEFORE the merge.
    openGates: []
  }),
  B33: deepFreeze({
    id: 'B33',
    title: 'bakery_order.cancelActor (who cancelled a pre-order, DR-BKY-11)',
    expectedCount: 1,
    migrations: ['20261209000001-bakery-cancel-actor.js'],
    // VB-03 (V1 vertical gap register §4, DR-BKY-11): a customer cancellation
    // keeps the DP; a store cancellation must return it. Additive, nullable
    // column so existing rows and the POS order are untouched; the migration
    // replays safely. Additive column read by the model, so run B33 BEFORE the
    // merge.
    openGates: []
  }),
  B34: deepFreeze({
    id: 'B34',
    title: 'tenant.isDemo + provisioning_idempotency (VC-01 G1 provisioning)',
    expectedCount: 1,
    migrations: ['20261210000001-provisioning-foundation.js'],
    // VC-01 G1 (V1 vertical gap register §4): atomic tenant provisioning.
    // Adds the demo flag and the replay table the provision endpoint writes;
    // the model reads both, so run B34 BEFORE the merge.
    openGates: []
  }),
  B35: deepFreeze({
    id: 'B35',
    title: 'expense_payment.idempotencyKey (RV6-7 / BA-05 markPaid retry)',
    expectedCount: 1,
    migrations: ['20261218000001-expense-payment-idempotency.js'],
    // RV6-7 / BA-05: the expense payment model reads idempotencyKey and the
    // partial unique index serialises same-key retries, so run B35 BEFORE
    // the merge.
    openGates: []
  }),
  B36: deepFreeze({
    id: 'B36',
    title: 'tenant.demoExpiresAt (DR-33 demo tenants expire)',
    expectedCount: 1,
    migrations: ['20261219000001-tenant-demo-expiry.js'],
    // DR-33: the tenant model reads demoExpiresAt (every authenticated
    // request loads tenants through it), so run B36 BEFORE the merge.
    openGates: []
  }),
  // B37 is reserved for Booking P3 (DR-32).
  B38: deepFreeze({
    id: 'B38',
    title: 'tenant.plan + tenant.moduleOverrides (DR-34 modules per customer)',
    expectedCount: 1,
    migrations: ['20261221000001-tenant-modules.js'],
    // DR-34: the tenant model reads both columns (every authenticated request
    // loads tenants through it), so run B38 BEFORE the merge.
    openGates: []
  }),
  B39: deepFreeze({
    id: 'B39',
    title: 'password_link (CON-9A one-time link to set a password)',
    expectedCount: 1,
    migrations: ['20261223000001-owner-credential-link.js'],
    // An owner password reset also closes open links, so run B39 BEFORE the merge.
    openGates: []
  }),
  B40: deepFreeze({
    id: 'B40',
    title: 'provisioning_idempotency.outletId nullable (register a tenant without an outlet)',
    expectedCount: 1,
    migrations: ['20261224000001-provision-without-outlet.js'],
    // Old code keeps working after it, so run B40 BEFORE the merge.
    openGates: []
  }),
  B41: deepFreeze({
    id: 'B41',
    title: 'location.posSettings (owner PIN of an F&B / Retail outlet)',
    expectedCount: 1,
    migrations: ['20261224000002-location-pos-settings.js'],
    // The location model selects this column: run B41 BEFORE the merge.
    openGates: []
  }),
  B42: deepFreeze({
    id: 'B42',
    title: 'user.mustChangePassword (CON-2/G7 force password change on first login)',
    expectedCount: 1,
    migrations: ['20261225000001-user-must-change-credential.js'],
    // The user model selects this column on every authenticated request, so
    // run B42 BEFORE the merge.
    openGates: []
  }),
  B43: deepFreeze({
    id: 'B43',
    title: 'Booking domain: booking* tables (double-booking EXCLUDE gist), tenant.bookingSettings',
    expectedCount: 1,
    migrations: ['20261226000001-booking-domain.js'],
    // The tenant model selects bookingSettings on every login, so run B43
    // BEFORE the merge. (B37, once reserved for this, stays unused: its place
    // in the order was before batches that already ran.)
    openGates: []
  }),
  B44: deepFreeze({
    id: 'B44',
    title: 'order_item.hppSnapshot numeric(15,2) → numeric(20,8)',
    expectedCount: 1,
    migrations: ['20261227000001-hpp-snapshot-precision.js'],
    // Safe before or after the deploy: without it PostgreSQL rounds the
    // snapshot to two decimals as before.
    openGates: []
  }),
  B45: deepFreeze({
    id: 'B45',
    title: 'Ingredient processing tables, ingredient.exactBaseCost',
    expectedCount: 1,
    migrations: ['20261228000001-ingredient-processing.js'],
    // The ingredient model selects exactBaseCost, so run B45 BEFORE the merge.
    openGates: []
  }),
  B46: deepFreeze({
    id: 'B46',
    title: 'stock_history.wasteValue (discarded ingredients)',
    expectedCount: 1,
    migrations: ['20261229000001-stock-history-waste-value.js'],
    // The stock_history model selects wasteValue, so run B46 BEFORE the merge.
    openGates: []
  }),
  B47: deepFreeze({
    id: 'B47',
    title: 'Consignment tables (goods left for sale)',
    expectedCount: 1,
    migrations: ['20261230000001-consignment.js'],
    // The cash-flow report reads consignment, so run B47 BEFORE the merge.
    openGates: []
  }),
  B48: deepFreeze({
    id: 'B48',
    title: 'Ingredients in a stock transfer',
    expectedCount: 1,
    migrations: ['20261231000001-stock-transfer-ingredient.js'],
    // The transfer screens select the new columns, so run B48 BEFORE the merge.
    openGates: []
  }),
  B49: deepFreeze({
    id: 'B49',
    title: 'Store credit (kas bon) as a ledger tender',
    expectedCount: 1,
    migrations: ['20270101000001-store-credit-tender.js'],
    // Until B49 runs only a credit sale is refused; everything else works.
    openGates: []
  }),
  B50: deepFreeze({
    id: 'B50',
    title: 'Fixed assets and loans',
    expectedCount: 1,
    migrations: ['20270102000001-fixed-assets-and-loans.js'],
    // Every accounting report reads fixed_asset, so run B50 BEFORE the merge.
    openGates: []
  }),
  B51: deepFreeze({
    id: 'B51',
    title: 'Platform settings',
    expectedCount: 1,
    migrations: ['20270103000001-platform-setting.js'],
    // Until B51 runs only the settings endpoints fail; nothing else reads it.
    openGates: []
  }),
  B52: deepFreeze({
    id: 'B52',
    title: 'Demo sign-ups from the website',
    expectedCount: 1,
    migrations: ['20270104000001-demo-signup.js'],
    // Until B52 runs only the demo sign-up endpoints fail.
    openGates: []
  })
})

const BATCH_ORDER = Object.freeze([
  'B1',
  'B2',
  'B3',
  'B4',
  'B5',
  'B6',
  'B7',
  'B8',
  'B9',
  'B10',
  'B11',
  'B12',
  'B13',
  'B14',
  'B15',
  'B16',
  'B17',
  'B18',
  'B19',
  'B20',
  'B21',
  'B22',
  'B23',
  'B24',
  'B25',
  'B26',
  'B27',
  'B28',
  'B29',
  'B30',
  'B31',
  'B32',
  'B33',
  'B34',
  'B35',
  'B36',
  'B38',
  'B39',
  'B40',
  'B41',
  'B42',
  'B43',
  'B44',
  'B45',
  'B46',
  'B47',
  'B48',
  'B49',
  'B50',
  'B51',
  'B52'
])

// D-08 B1 resume contracts. A resume finishes a batch whose earlier members
// were recorded by an interrupted run; it never redefines the batch (the
// frozen B1 list above is the single source of membership). Each resume pins
// the exact incident ledger it may continue from and the ledger it must leave.
//
// B1-D05: on 2026-10-08 the production B1 run recorded B1 #1–#12 normally and
// D-05 aborted in its own preflight P1 (`unparseable active phone values
// (count=4)`, fail closed: no DDL, no rewrite). SequelizeMeta = 223 + 12 = 235.
// Record: docs/superpowers/evidence/d08-b1-d05-resume-record.md.
const deepFreezeResume = (resume) =>
  Object.freeze({
    ...resume,
    migrations: Object.freeze([...resume.migrations]),
    openGates: Object.freeze(resume.openGates.map((g) => Object.freeze({ ...g })))
  })

const BATCH_RESUMES = Object.freeze({
  'B1-D05': deepFreezeResume({
    id: 'B1-D05',
    batch: 'B1',
    title: 'B1 resume: D-05 only, after the 2026-10-08 D-05 preflight abort',
    recordedCount: 12,
    migrations: ['20261012000001-d05-member-identity-uniqueness.js'],
    ledgerBefore: 235,
    ledgerAfter: 236,
    postconditions: 'D05_MEMBER_IDENTITY',
    // D05-AFFECTED-ROWS-DISPOSITIONED: RESOLVED 2026-10-08 by formal gate
    // review (docs/superpowers/evidence/d08-b1-d05-gate-review-record.md:
    // owner TEST dispositions for all four affected rows, authorized full
    // reset superseding per-row verification, 9+9 live fixture lifecycle,
    // clean M08 recapture, 184 green automated tests). Gate clearance makes
    // B1-D05 governance-eligible only: execution still needs its own explicit
    // authorization plus, per the D-08 record and RELEASING.md, an
    // execution-time restore point and fresh read-only preconditions.
    openGates: []
  })
})

// D-05 postconditions, as PostgreSQL renders them in pg_indexes.indexdef
// (contract record d05-member-identity-contract.md §3.2): the four partial
// unique indexes exist on public.member with their expressions and
// predicates, no superseded historical member uniqueness object survives,
// and the backfill left no active non-guest phone outside E.164 form.
// Fragments (not whole strings) are matched, as in the D-05 migration test,
// so the check does not depend on the server's exact deparse formatting;
// the runner records the observed definitions verbatim as evidence.
const D05_TARGET_INDEXES = Object.freeze({
  uq_member_store_name_ci: Object.freeze(['(store, lower(TRIM(BOTH FROM name)))', '(store IS NOT NULL)', '("deletedAt" IS NULL)']),
  uq_member_global_name_ci: Object.freeze(['(lower(TRIM(BOTH FROM name)))', '(store IS NULL)', '("deletedAt" IS NULL)']),
  uq_member_phone_e164: Object.freeze(['("phoneNumber")', '("deletedAt" IS NULL)', "((\"phoneNumber\")::text !~~ 'GUEST-%'::text)"]),
  uq_member_email_ci: Object.freeze(['(lower(TRIM(BOTH FROM email)))', '("deletedAt" IS NULL)', '(email IS NOT NULL)'])
})
const D05_HISTORICAL_OBJECTS = Object.freeze([
  'uq_member_name',
  'uq_member_phoneNumber',
  'uq_member_email',
  'uq_member_store_name',
  'uq_member_global_name'
])

function verifyD05MemberIdentity(state) {
  const indexDefs = state && state.indexDefs
  const constraintNames = state && state.constraintNames
  const nonCanonical = state && state.nonCanonicalActivePhones
  if (!indexDefs || typeof indexDefs !== 'object' || !Array.isArray(constraintNames) || !Number.isInteger(nonCanonical)) {
    return { ok: false, failures: ['member index/constraint/phone state unavailable'] }
  }
  const failures = []
  for (const [name, fragments] of Object.entries(D05_TARGET_INDEXES)) {
    const def = indexDefs[name]
    if (typeof def !== 'string') {
      failures.push(`index ${name} missing`)
      continue
    }
    if (!def.startsWith('CREATE UNIQUE INDEX ')) failures.push(`index ${name} is not UNIQUE`)
    for (const f of ['ON public.member USING btree ', ...fragments]) {
      if (!def.includes(f)) failures.push(`index ${name} definition lacks "${f}"`)
    }
  }
  for (const name of D05_HISTORICAL_OBJECTS) {
    if (Object.prototype.hasOwnProperty.call(indexDefs, name) || constraintNames.includes(name)) {
      failures.push(`historical ${name} still present`)
    }
  }
  if (nonCanonical !== 0) failures.push(`${nonCanonical} active non-guest phone(s) not in E.164 form`)
  return { ok: failures.length === 0, failures }
}

const POSTCONDITIONS = Object.freeze({ D05_MEMBER_IDENTITY: verifyD05MemberIdentity })
const D05_TARGET_INDEX_NAMES = Object.freeze(Object.keys(D05_TARGET_INDEXES))

// B3 execution guards. M3 adds a CHECK constraint, which takes an ACCESS
// EXCLUSIVE lock on "transaction" (blocks reads and writes while held or
// queued), so the B3 run is bounded server-side and verified afterwards.
//
// Session guard: the spawned sequelize-cli process (and only that process)
// gets lock_timeout / statement_timeout / application_name through the pg
// driver's PGOPTIONS / PGAPPNAME environment fallback (pg 8.x reads them
// only when the connection config sets no `options` / `application_name`;
// config/config.js sets neither). A pooler may reject or silently drop
// startup options, so the runner proves the values are in effect on the
// target endpoint (read-only probe) before it starts the migration.
const BATCH_SESSION_GUARDS = Object.freeze({
  B3: Object.freeze({ lockTimeoutMs: 3000, statementTimeoutMs: 60000, applicationName: 'd08-b3-m3' })
})

// Transaction-scoped advisory lock serializing guarded D-08 runs (B3).
// Transaction-scoped (not session-scoped) so a transaction-mode pooler can
// never strand it on a pooled server connection. Fixed, namespaced 64-bit
// key (two 32-bit halves) derived from 'd08-batch-runner/v1', following the
// CAP-003 precedent (scripts/controlled-apply-production.js advisoryLockKeys).
const D08_RUNNER_LOCK_KEYS = (() => {
  const h = require('crypto').createHash('sha256').update('d08-batch-runner/v1').digest()
  return Object.freeze([h.readInt32BE(0), h.readInt32BE(4)])
})()

function sessionEnv(guard) {
  return {
    PGOPTIONS: `-c lock_timeout=${guard.lockTimeoutMs} -c statement_timeout=${guard.statementTimeoutMs}`,
    PGAPPNAME: guard.applicationName
  }
}

// `observed` is what the target server reports for a connection opened with
// sessionEnv(guard): { lockTimeoutMs, statementTimeoutMs, applicationName }.
function verifySessionSettings(observed, guard) {
  if (!observed || typeof observed !== 'object') return { ok: false, failures: ['session settings unavailable'] }
  const failures = []
  if (observed.lockTimeoutMs !== guard.lockTimeoutMs) {
    failures.push(`lock_timeout is ${observed.lockTimeoutMs} ms, expected ${guard.lockTimeoutMs} ms`)
  }
  if (observed.statementTimeoutMs !== guard.statementTimeoutMs) {
    failures.push(`statement_timeout is ${observed.statementTimeoutMs} ms, expected ${guard.statementTimeoutMs} ms`)
  }
  if (observed.applicationName !== guard.applicationName) {
    failures.push(`application_name is "${observed.applicationName}", expected "${guard.applicationName}"`)
  }
  return { ok: failures.length === 0, failures }
}

// M3 state contract. The expected constraint is an independent literal —
// never read back from the migration — so neither a drifted migration nor a
// pre-existing same-named constraint (M3's `IF NOT EXISTS` checks the name
// only) can verify itself. PostgreSQL renders `"typePayment" IN (...)` on a
// VARCHAR column as `= ANY (ARRAY[...])` (verified on 14.19 and 17.11); any
// other rendering fails closed.
const M3_MIGRATION = '20261013000005-p1-canonical-payment-check.js'
const M3_CONSTRAINT = Object.freeze({
  name: 'transaction_typepayment_canonical',
  schema: 'public',
  table: 'transaction',
  column: 'typePayment',
  values: Object.freeze(['CASH', 'CARD', 'BANK_TRANSFER', 'E_WALLET', 'QRIS', 'POINTS', 'OTHER'])
})
const M3_DEF_PATTERN = /^CHECK \(\(\("typePayment"\)::text = ANY \(\(ARRAY\[(.+)\]\)::text\[\]\)\)\)( NOT VALID)?$/
const M3_VALUE_PATTERN = /^'([A-Z_]+)'::character varying$/

function parseM3Definition(def) {
  const match = typeof def === 'string' ? M3_DEF_PATTERN.exec(def) : null
  if (!match) return null
  const values = match[1].split(', ').map((item) => {
    const v = M3_VALUE_PATTERN.exec(item)
    return v ? v[1] : null
  })
  if (values.includes(null)) return null
  return { values, notValid: Boolean(match[2]) }
}

function m3StateAvailable(state) {
  return Boolean(state) && Array.isArray(state.constraints) && Number.isInteger(state.ledgerCount) && Boolean(state.column)
}

// M3 relies on "typePayment" being NOT NULL (a CHECK passes NULL). `column`
// is the catalog view of exactly public.transaction("typePayment"):
// { relation: 'public.transaction' | null, relkind, matches, notNull }.
function m3ColumnFailures(column) {
  if (!column || typeof column !== 'object') return ['public.transaction("typePayment") state unavailable']
  if (column.relation !== `${M3_CONSTRAINT.schema}.${M3_CONSTRAINT.table}`) return ['relation public.transaction not found']
  if (column.relkind !== 'r' && column.relkind !== 'p') return [`public.transaction is not a table (relkind ${column.relkind})`]
  if (column.matches !== 1) return [`column "${M3_CONSTRAINT.column}" found ${column.matches} time(s) on public.transaction, expected exactly 1`]
  if (column.notNull !== true) return [`column "${M3_CONSTRAINT.column}" is not NOT NULL (attnotnull ${column.notNull}); M3 relies on it`]
  return []
}

// Before B3 spawns: public.transaction("typePayment") exists and is NOT
// NULL, no same-named constraint exists anywhere, and M3 is unrecorded.
// A pre-existing constraint is never adopted (M3 would skip it and record
// the ledger over an unverified definition).
function verifyM3Absent(state) {
  if (!m3StateAvailable(state)) return { ok: false, failures: ['M3 constraint/ledger state unavailable'] }
  const failures = m3ColumnFailures(state.column)
  if (state.constraints.length) {
    failures.push(`constraint ${M3_CONSTRAINT.name} already exists (${state.constraints.length}) — inspect its definition independently; B3 never adopts a pre-existing constraint`)
  }
  if (state.ledgerCount !== 0) failures.push(`SequelizeMeta already records ${M3_MIGRATION} (${state.ledgerCount})`)
  return { ok: failures.length === 0, failures }
}

// After B3 returns: the column is still NOT NULL, and there is exactly one
// CHECK on public.transaction("typePayment"),
// exactly the seven canonical values, NOT VALID (convalidated = false; the
// VALIDATE step is M6), and M3 recorded exactly once.
function verifyM3CanonicalCheck(state) {
  if (!m3StateAvailable(state)) return { ok: false, failures: ['M3 constraint/ledger state unavailable'] }
  const failures = m3ColumnFailures(state.column)
  if (state.ledgerCount !== 1) failures.push(`SequelizeMeta records ${M3_MIGRATION} ${state.ledgerCount} time(s), expected exactly 1`)
  if (state.constraints.length !== 1) {
    failures.push(`expected exactly one constraint named ${M3_CONSTRAINT.name}, found ${state.constraints.length}`)
    return { ok: false, failures }
  }
  const c = state.constraints[0]
  if (c.schema !== M3_CONSTRAINT.schema || c.table !== M3_CONSTRAINT.table) {
    failures.push(`constraint is on ${c.schema}.${c.table}, expected ${M3_CONSTRAINT.schema}.${M3_CONSTRAINT.table}`)
  }
  if (c.contype !== 'c') failures.push(`constraint type is "${c.contype}", expected CHECK ("c")`)
  if (!Array.isArray(c.columns) || c.columns.length !== 1 || c.columns[0] !== M3_CONSTRAINT.column) {
    failures.push(`constraint columns are ${JSON.stringify(c.columns)}, expected ["${M3_CONSTRAINT.column}"]`)
  }
  if (c.convalidated !== false) failures.push(`convalidated is ${c.convalidated}, expected false (NOT VALID; VALIDATE is M6)`)
  const parsed = parseM3Definition(c.def)
  if (!parsed) {
    failures.push(`definition does not match the canonical CHECK shape: ${c.def}`)
  } else {
    if (!parsed.notValid) failures.push('definition is not NOT VALID')
    const expected = M3_CONSTRAINT.values
    const unexpected = parsed.values.filter((v) => !expected.includes(v))
    const missing = expected.filter((v) => !parsed.values.includes(v))
    if (unexpected.length) failures.push(`definition allows non-canonical value(s): ${unexpected.join(', ')}`)
    if (missing.length) failures.push(`definition lacks canonical value(s): ${missing.join(', ')}`)
    if (new Set(parsed.values).size !== parsed.values.length) failures.push('definition lists a value more than once')
  }
  return { ok: failures.length === 0, failures }
}

// Batches whose run is bracketed by read-only state checks.
const BATCH_STATE_CHECKS = Object.freeze({
  B3: Object.freeze({ id: 'M3_CANONICAL_CHECK', before: verifyM3Absent, after: verifyM3CanonicalCheck })
})

function validateResumeDefinition(resume, batches = E2_BATCHES) {
  const errors = []
  const batch = resume && Object.prototype.hasOwnProperty.call(batches, resume.batch) ? batches[resume.batch] : null
  if (!batch) return [`unknown base batch "${resume && resume.batch}"`]
  for (const e of validateBatchDefinition(batch)) errors.push(`base batch ${batch.id}: ${e}`)
  const list = Array.isArray(resume.migrations) ? resume.migrations : []
  if (list.length === 0) errors.push('resume lists no migrations')
  if (!Number.isInteger(resume.recordedCount) || resume.recordedCount + list.length !== batch.migrations.length) {
    errors.push(`recordedCount ${resume.recordedCount} + ${list.length} resume member(s) must equal the ${batch.migrations.length} members of ${batch.id}`)
  }
  const suffix = batch.migrations.slice(batch.migrations.length - list.length)
  if (list.length === 0 || list.some((m, i) => m !== suffix[i])) {
    errors.push(`resume members must be exactly the last ${list.length} member(s) of ${batch.id} (suffix), in order`)
  }
  if (!Number.isInteger(resume.ledgerBefore) || resume.ledgerAfter !== resume.ledgerBefore + list.length) {
    errors.push(`ledgerAfter ${resume.ledgerAfter} must equal ledgerBefore ${resume.ledgerBefore} + ${list.length}`)
  }
  if (!Object.prototype.hasOwnProperty.call(POSTCONDITIONS, resume.postconditions)) {
    errors.push(`unknown postcondition check "${resume.postconditions}"`)
  }
  return errors
}

// Decides whether `sequelize-cli db:migrate --to <to>` would execute exactly
// the resume members from exactly the pinned incident ledger: the batch
// prefix is fully recorded, no resume member is recorded, the ledger has the
// pinned row count with no duplicates, the pending list starts with exactly
// the resume members, and no governance gate is open.
function evaluateResume({ resumeId, files, metaNames, batches = E2_BATCHES, resumes = BATCH_RESUMES }) {
  const resume = Object.prototype.hasOwnProperty.call(resumes, resumeId) ? resumes[resumeId] : null
  if (!resume) return { ok: false, reasons: [`unknown resume "${resumeId}" (known: ${Object.keys(resumes).join(', ')})`] }
  const reasons = validateResumeDefinition(resume, batches).map((e) => `resume ${resumeId}: ${e}`)
  if (!Array.isArray(files) || !Array.isArray(metaNames)) {
    reasons.push(`resume ${resumeId}: repository files or SequelizeMeta state unavailable`)
    return { ok: false, reasons, resume }
  }
  if (reasons.length === 0) {
    const batch = batches[resume.batch]
    const prefix = batch.migrations.slice(0, resume.recordedCount)
    const fileSet = new Set(files)
    const recorded = new Set(metaNames)
    if (recorded.size !== metaNames.length) reasons.push(`resume ${resumeId}: SequelizeMeta contains duplicate names`)
    const missing = batch.migrations.filter((m) => !fileSet.has(m))
    if (missing.length) reasons.push(`resume ${resumeId}: missing migration file(s): ${missing.join(', ')}`)
    const notRecorded = prefix.filter((m) => !recorded.has(m))
    if (notRecorded.length) {
      reasons.push(`resume ${resumeId}: expected recorded ${batch.id} member(s) not recorded: ${notRecorded.join(', ')}`)
    }
    const already = resume.migrations.filter((m) => recorded.has(m))
    if (already.length) reasons.push(`resume ${resumeId}: already recorded in SequelizeMeta: ${already.join(', ')}`)
    if (metaNames.length !== resume.ledgerBefore) {
      reasons.push(`resume ${resumeId}: SequelizeMeta has ${metaNames.length} row(s); the ${resumeId} resume requires exactly ${resume.ledgerBefore} (verified incident state)`)
    }
    if (reasons.length === 0) {
      const pending = [...files].sort().filter((f) => !recorded.has(f))
      const to = resume.migrations[resume.migrations.length - 1]
      const window = pending.slice(0, pending.indexOf(to) + 1)
      const outside = window.filter((f) => !resume.migrations.includes(f))
      if (outside.length) {
        reasons.push(`resume ${resumeId}: pending migration(s) outside ${resumeId} would run first: ${outside.join(', ')}`)
      } else if (window.length !== resume.migrations.length) {
        reasons.push(`resume ${resumeId}: would execute ${window.length} migrations, expected ${resume.migrations.length}`)
      }
    }
  }
  for (const gate of resume.openGates) reasons.push(`resume ${resumeId}: open governance gate ${gate.id} — ${gate.reason}`)
  if (reasons.length) return { ok: false, reasons, resume }
  return {
    ok: true,
    reasons: [],
    resume,
    migrations: [...resume.migrations],
    to: resume.migrations[resume.migrations.length - 1],
    ledgerAfter: resume.ledgerAfter
  }
}

function validateBatchDefinition(batch) {
  const errors = []
  const list = Array.isArray(batch?.migrations) ? batch.migrations : []
  if (list.length === 0) errors.push('contract lists no migrations')
  if (list.some((m) => typeof m !== 'string' || !m.endsWith('.js'))) errors.push('contract entries must be migration filenames')
  for (let i = 1; i < list.length; i++) {
    if (!(list[i - 1] < list[i])) {
      errors.push(`contract is not strictly ascending in filename order at ${list[i - 1]} → ${list[i]}`)
      break
    }
  }
  if (batch?.expectedCount !== list.length) {
    errors.push(`expected ${batch?.expectedCount} migrations, contract lists ${list.length}`)
  }
  return errors
}

// Decides whether `sequelize-cli db:migrate --to <to>` would execute exactly
// this batch: every member exists, none is recorded yet, the pending list
// (files − SequelizeMeta, filename order) starts with exactly these members,
// and no governance gate is open.
function evaluateBatch({ batchId, files, metaNames, batches = E2_BATCHES, resumes = BATCH_RESUMES }) {
  const batch = Object.prototype.hasOwnProperty.call(batches, batchId) ? batches[batchId] : null
  if (!batch) return { ok: false, reasons: [`unknown batch "${batchId}" (known: ${Object.keys(batches).join(', ')})`] }
  const reasons = validateBatchDefinition(batch).map((e) => `batch ${batchId}: ${e}`)
  if (!Array.isArray(files) || !Array.isArray(metaNames)) {
    reasons.push(`batch ${batchId}: repository files or SequelizeMeta state unavailable`)
    return { ok: false, reasons, batch }
  }
  const fileSet = new Set(files)
  const recorded = new Set(metaNames)
  const missing = batch.migrations.filter((m) => !fileSet.has(m))
  if (missing.length) reasons.push(`batch ${batchId}: missing migration file(s): ${missing.join(', ')}`)
  const already = batch.migrations.filter((m) => recorded.has(m))
  if (already.length) {
    const resumeIds = Object.keys(resumes).filter((id) => resumes[id].batch === batchId)
    const hint = resumeIds.length
      ? `; a partially recorded batch continues only through its reviewed resume contract (--resume ${resumeIds.join(' | ')})`
      : ''
    reasons.push(`batch ${batchId}: already recorded in SequelizeMeta (unexpected ledger state): ${already.join(', ')}${hint}`)
  }
  if (reasons.length === 0) {
    const pending = [...files].sort().filter((f) => !recorded.has(f))
    const members = new Set(batch.migrations)
    const to = batch.migrations[batch.migrations.length - 1]
    const window = pending.slice(0, pending.indexOf(to) + 1)
    const outside = window.filter((f) => !members.has(f))
    if (outside.length) {
      reasons.push(`batch ${batchId}: pending migration(s) outside batch ${batchId} would run first: ${outside.join(', ')}`)
    } else if (window.length !== batch.expectedCount) {
      reasons.push(`batch ${batchId}: would execute ${window.length} migrations, expected ${batch.expectedCount}`)
    }
  }
  for (const gate of batch.openGates) reasons.push(`batch ${batchId}: open governance gate ${gate.id} — ${gate.reason}`)
  if (reasons.length) return { ok: false, reasons, batch }
  return { ok: true, reasons: [], batch, migrations: [...batch.migrations], to: batch.migrations[batch.migrations.length - 1] }
}

function pendingBatchMembers({ files, metaNames, batches = E2_BATCHES }) {
  const recorded = new Set(metaNames)
  const fileSet = new Set(files)
  const out = []
  for (const id of Object.keys(batches)) {
    for (const migration of batches[id].migrations) {
      if (fileSet.has(migration) && !recorded.has(migration)) out.push({ batch: id, migration })
    }
  }
  return out.sort((a, b) => (a.migration < b.migration ? -1 : 1))
}

// Post-run check: the runner must have recorded exactly the batch.
function verifyBatchRecorded({ migrations, before, after }) {
  const was = new Set(before)
  const added = after.filter((n) => !was.has(n))
  const now = new Set(after)
  const unexpected = added.filter((n) => !migrations.includes(n))
  const missing = migrations.filter((m) => !now.has(m))
  return { ok: unexpected.length === 0 && missing.length === 0, added, unexpected, missing }
}

module.exports = {
  E2_BATCHES,
  BATCH_ORDER,
  BATCH_RESUMES,
  POSTCONDITIONS,
  D05_TARGET_INDEX_NAMES,
  BATCH_SESSION_GUARDS,
  BATCH_STATE_CHECKS,
  D08_RUNNER_LOCK_KEYS,
  M3_MIGRATION,
  M3_CONSTRAINT,
  sessionEnv,
  verifySessionSettings,
  parseM3Definition,
  verifyM3Absent,
  verifyM3CanonicalCheck,
  validateBatchDefinition,
  validateResumeDefinition,
  evaluateBatch,
  evaluateResume,
  pendingBatchMembers,
  verifyBatchRecorded
}
