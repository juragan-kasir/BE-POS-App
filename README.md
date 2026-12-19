# Bisa Nota - Backend API

[![Node.js](https://img.shields.io/badge/Node.js-v18+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/License-ISC-blue.svg)](LICENSE)

Point of Sale (POS) backend API built with Node.js, Express, and PostgreSQL. One backend serves four business types per outlet: F&B/retail POS, laundry (`/laundry`), salon & barbershop (`/salon`) and bakery/catering pre-orders (`/bakery`).

> **Checkpoint:** reconciled against `development` `2fbd8864` on 2026-12-05. Current scale: 652 route handlers (646 static + 6 salon appointment transitions) + 3 inline routes, 128 models, 268 migrations, 457 Jest test files, 6 Vercel daily crons.

## Tech Stack

| Category | Technology |
|----------|-----------|
| **Runtime** | Node.js v18+ |
| **Framework** | Express.js |
| **Database** | PostgreSQL with Sequelize ORM |
| **Real-time** | Socket.IO |
| **Auth** | JWT + bcrypt + DB-backed authorization session (`disabledAt`, revocation) |
| **Validation** | Zod |
| **File Storage** | Cloudinary (`@aws-sdk/client-s3` is a dependency but no code imports it) |
| **PDF Generation** | PDFKit |
| **Excel** | ExcelJS |
| **Security** | Helmet, CORS, express-rate-limit |
| **Monitoring** | Sentry (`SENTRY_DSN`) |
| **Deployment** | UAT: Vercel from `development` (serverless, 6 daily crons) · Production: Railway from `master` |

---

## Getting Started

### Prerequisites

- Node.js v18+
- PostgreSQL v14+
- npm or yarn

### Installation

```bash
git clone <repository-url>
cd BE-POS-APP
npm install
```

### Environment Variables

Copy `.env.example` to `.env` and fill it in. Variables read by the code (`process.env.*` in `api/`, `utils/`, `config/`):

| Group | Variables |
|-------|-----------|
| Server | `PORT` (default 5001), `NODE_ENV`, `TRUST_PROXY_HOPS`, `VERCEL` (set by Vercel; disables Socket.IO + in-process schedulers) |
| Database | dev `DB_DEV_HOST/PORT/USERNAME/PASSWORD/DATABASE`; test `DB_TEST_DATABASE`; staging `STAGING_DB_*`; production `POSTGRES_HOST/PORT/USER/PASSWORD/DATABASE` |
| Auth | `JWT_SECRET_KEY`, `JWT_EXPIRED_IN`, `JWT_REMEMBER_ME_EXPIRED_IN`, `PUBLIC_REGISTRATION_ENABLED` (sign-up closed unless set), `AUTHZ_OWNER_V2` (owner → tenant → outlet roles and `/onboarding`; off by default) |
| CORS | `CORS_ORIGIN`, `FRONTEND_URL` |
| Rate limits | `GLOBAL_RATE_LIMIT_WINDOW_MS`, `GLOBAL_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_WINDOW_MS`, `AUTH_RATE_LIMIT_MAX`, `CUSTOMER_ORDER_RATE_LIMIT` |
| Schedulers | `CRON_SECRET` (min 32 chars; `/internal/*` fail closed without it), `QR_PENDING_EXPIRY_MINUTES` (QR expiry off when unset), `BACKUP_DIR` |
| Integrations | `CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET`, `SMTP_HOST/PORT/USER/PASS/FROM`, `SENTRY_DSN`, `GEMINI_API_KEY` (FAQ), `ASSISTANT_SERVICE_SECRET` + `AI_CORE_URL` + `AI_CORE_API_KEY` (AI assistant), `BT_PRINTER_MAC` |
| Seeds | `SEED_SUPER_ADMIN_PASSWORD`, `SEED_ADMIN_PASSWORD`, `SEED_KASIR_PASSWORD`, `SEED_PLATFORM_TEAM_PASSWORD` / `SEED_PLATFORM_<NAME>_PASSWORD` (platform team: teddy, angga, luthfi, surya, febi, michael — ordinary accounts with an ACTIVE `platform_admin` grant, which makes them platform admins even with `AUTHZ_OWNER_V2` off) |
| Misc | `APP_NAME`, `ATTENDANCE_GEOFENCE_METERS`, `REVIEW_AUTO_PUBLISH` |

> `.env.example` does not yet list `QR_PENDING_EXPIRY_MINUTES`, `SMTP_*`, `GEMINI_API_KEY` or the rate-limit overrides. The AWS S3 variables in older docs are not read by any code.

### Database Setup

> **DANGER — `npm run sync` is NOT a migration runner.** It is a destructive
> schema recreation (`sequelize.sync({ force: true })`: drops and recreates
> schema objects). Production execution is **default-deny**: without both
> `ALLOW_DESTRUCTIVE_SYNC=I_UNDERSTAND_THIS_WIPES_PROD` and `--force` the
> command refuses before connecting. Destructive production sync is prohibited.
> Production migration-ledger reconciliation is a separate upcoming phase and
> is not covered by any command below.

```bash
# DESTRUCTIVE local-only schema recreation (drops local schema, NOT migrations):
npm run sync -- --force            # requires NODE_ENV=development/test, explicit --force

npm run sync:inventory    # UNAVAILABLE — referenced script is not present in this repo; do not use

# Fresh local database (empty or not yet created) — run this FIRST:
npm run db:bootstrap               # loads scripts/dev-schema.sql, stamps db/migration-baseline.txt, then runs npm run migrate
npm run db:bootstrap -- --env test # same for the test database
npx sequelize-cli db:seed:all      # optional: default roles, admin users, payment methods, tax configs, platform team
#   passwords: SEED_SUPER_ADMIN_PASSWORD, SEED_ADMIN_PASSWORD, SEED_KASIR_PASSWORD,
#   SEED_PLATFORM_TEAM_PASSWORD (or SEED_PLATFORM_<NAME>_PASSWORD); unset = random, unusable

# Empty a database back to "seed only" (every table except SequelizeMeta and
# region is truncated, then every seeder runs again). Dry run first:
npm run reset-data -- --force
npm run reset-data -- --force --confirm-host=<host> --confirm-db=<db>   # executes
# Remote (NODE_ENV=production / Neon) also needs
# ALLOW_DESTRUCTIVE_SYNC=I_UNDERSTAND_THIS_WIPES_PROD and --backup=<existing dump file>.

# Sequelize migration workflow (incremental, ledger-tracked):
npm run migrate                    # scripts/run-migrations.js: preflight checks, then pinned sequelize-cli db:migrate (never run against production in this phase)
# NOTE: the migration chain is snapshot-first — core tables (user, product,
# order, location, category) have no createTable migration, so `migrate` on
# an EMPTY database fails at the second file. Use db:bootstrap for that.

# Test/dev database setup (deterministic, isolated test DB):
# Jest globalSetup (scripts/setup-test-db.js) clones the dev schema and
# truncates the isolated test database automatically; no manual sync needed.
```

### Development

```bash
npm run dev               # Start server with nodemon
```

### Production

```bash
npm start                 # Start server
```

---

## Project Structure

```
BE-POS-APP/
├── api/
│   ├── index.js              # Express app entry + 3 inline HTTP routes + thermal print endpoint
│   ├── controller/           # Route controllers (79 files + salon/ folder)
│   ├── routes/               # API routes (81 modules)
│   ├── middleware/
│   │   └── validate.js       # Zod validation middleware
│   ├── service/              # Domain services (pricing, stock, accounting outbox, salon slots, …)
│   │   └── socket.js         # Socket.IO service
│   └── validation/
│       └── schemas.js        # Zod schemas
├── config/
│   ├── config.js             # Sequelize DB config
│   └── database.js           # Database connection
├── db/
│   ├── models/               # Sequelize models (128 files)
│   ├── migrations/           # Database migrations
│   └── seeders/              # Database seeders
├── utils/
│   ├── authorization.js      # Auth middleware + RBAC
│   ├── jwtConvert.js         # JWT helpers
│   ├── cloudinaryStorage.js  # Cloud storage
│   ├── excelTemplate.js      # Excel import/export
│   ├── generateInvoicePdf.js # PDF generation
│   ├── auditLog.js           # Audit logging
│   ├── auditFields.js        # Audit field enrichment
│   ├── constants.js          # App constants
│   ├── createNotification.js # Notification helper
│   ├── storeValidation.js    # Store access validation
│   ├── userContext.js        # AsyncLocalStorage user context
├── scripts/                  # Migration & utility scripts
├── docs/                     # Documentation
├── API_DOCUMENTATION.md      # API reference (see the coverage note under API Endpoints)
└── vercel.json               # Vercel deployment config
```

---

## API Response Format

### Success
```json
{
  "success": true,
  "message": "Success",
  "data": { ... }
}
```

### Error
```json
{
  "success": false,
  "message": "Error message"
}
```

### Paginated
```json
{
  "success": true,
  "message": "Success",
  "data": [...],
  "pagination": {
    "currentPage": 1,
    "pageSize": 10,
    "totalItems": 100,
    "totalPages": 10
  }
}
```

---

## API Endpoints

The endpoint reference is [`API_DOCUMENTATION.md`](./API_DOCUMENTATION.md) (auth, request and response per route). This README only lists the route modules, so it cannot drift from the code: 81 modules, 652 handlers, mounted in `api/index.js`, plus 3 inline routes (`GET /health`, `POST /print-thermal`, `GET /`).

> **Coverage gap (2026-12-05):** `API_DOCUMENTATION.md` was last reconciled at `c9fe118` (2026-10-23). It has no `/laundry` or `/bakery` section yet, and it lacks the salon S2 routes (shift, checkout, orders and refund, queue, reports, `/salon/me`, shift-swap approval, outlet owner PIN) plus `POST /onboarding/tenants`, `GET /location/get-location-mine`, `GET /order/customer-table` and `POST /order/:id/payments`. Until it catches up, the route files are the reference for those.

| Mount | Route file (`api/routes/`) | Handlers |
|-------|----------------------------|----------|
| `/accounting` | `accounting.js` | 11 |
| `/accounts-receivable` | `accountsReceivable.js` | 7 |
| `/assignments` | `assignment.js` | 3 |
| `/assistant` | `assistant.js` | 7 |
| `/attendance` | `attendance.js` | 4 |
| `/audit-log` | `auditLog.js` | 2 |
| `/auth` | `auth.js` | 11 |
| `/auth` | `authorizationContext.js` | 4 |
| `/backup` | `backup.js` | 7 |
| `/bakery` | `bakery.js` | 16 |
| `/best-selling` | `best-selling.js` | 5 |
| `/bom` | `bom.js` | 7 |
| `/business-trip` | `businessTrip.js` | 6 |
| `/cash-register` | `cashRegister.js` | 13 |
| `/category` | `category.js` | 8 |
| `/currency` | `currency.js` | 6 |
| `/delivery` | `delivery.js` | 17 |
| `/department` | `department.js` | 9 |
| `/discount` | `discount.js` | 10 |
| `/effective-scope` | `effectiveScope.js` | 1 |
| `/employee` | `employee.js` | 9 |
| `/expense` | `expense.js` | 14 |
| `/expense-category` | `expenseCategory.js` | 4 |
| `/export` | `exportMaster.js` | 1 |
| `/faq` | `faq.js` | 2 |
| `/goods-receipt` | `goodsReceipt.js` | 8 |
| `/goods-request` | `goodsRequest.js` | 6 |
| `/ingredient` | `ingredient.js` | 11 |
| `/ingredient-category` | `ingredientCategory.js` | 8 |
| `/internal` | `internal.js` | 7 |
| `/inventory` | `inventory.js` | 11 |
| `/invoice` | `invoice.js` | 3 |
| `/laundry` | `laundry.js` | 13 |
| `/location` | `location.js` | 13 |
| `/member` | `member.js` | 6 |
| `/member-tier` | `memberTier.js` | 7 |
| `/memberships` | `membership.js` | 5 |
| `/notification` | `notification.js` | 4 |
| `/onboarding` | `onboarding.js` | 1 (404 while `AUTHZ_OWNER_V2` is off) |
| `/order` | `order.js` | 21 |
| `/overtime` | `overtime.js` | 5 |
| `/overview` | `overview.js` | 10 |
| `/parked-cart` | `parkedCart.js` | 5 |
| `/pos` | `pos.js` | 20 |
| `/position` | `position.js` | 10 |
| `/product` | `product.js` | 11 |
| `/product-bundle` | `productBundle.js` | 7 |
| `/production-order` | `productionOrder.js` | 8 |
| `/promo` | `promo.js` | 11 |
| `/purchase-order` | `purchaseOrder.js` | 11 |
| `/purchase-payment` | `purchasePayment.js` | 7 |
| `/purchase-return` | `purchaseReturn.js` | 6 |
| `/queue` | `queue.js` | 7 |
| `/receipt` | `receipt.js` | 1 |
| `/regions` | `region.js` | 6 |
| `/report` | `report.js` | 5 |
| `/report` | `reportExport.js` | 2 |
| `/report-config` | `reportConfig.js` | 4 |
| `/reports` | `reporting.js` | 4 |
| `/reservation` | `reservation.js` | 6 |
| `/role` | `role.js` | 9 |
| `/salon` | `salon.js` | 69 (63 + 6 appointment transitions) |
| `/sales-return` | `salesReturn.js` | 4 |
| `/shift` | `shift.js` | 6 |
| `/shift-swap` | `shiftSwap.js` | 4 |
| `/shift-template` | `shiftTemplate.js` | 6 |
| `/social-media` | `social-media.js` | 4 |
| `/split-bill` | `splitBill.js` | 5 |
| `/stock-history` | `stockHistory.js` | 5 |
| `/stock-opname` | `stockOpname.js` | 11 |
| `/supplier` | `supplier.js` | 12 |
| `/supplier-bank-account` | `supplierBankAccount.js` | 5 |
| `/supplier-category` | `supplierCategory.js` | 5 |
| `/supplier-contact` | `supplierContact.js` | 5 |
| `/supplier-performance` | `supplierPerformance.js` | 6 |
| `/table` | `table.js` | 7 |
| `/tax-config` | `taxConfig.js` | 12 |
| `/tenants` | `tenant.js` | 5 |
| `/thermal-printer` | `thermalPrinter.js` | 4 |
| `/type-payment` | `type-payment.js` | 9 |
| `/waiter-request` | `waiter-request.js` | 5 |

Sub-category endpoints are **not mounted**; use categories.

---

## Roles & Permissions

| Role | Description | Access |
|------|-------------|--------|
| **super_admin** | Owner | All stores, all features |
| **admin** | Store Manager | Store-level access |
| **kasir** | POS Staff | POS + Membership |
| **user** | General Staff | Limited access |

RBAC is enforced via `requireRole` middleware in `utils/authorization.js`. Granular per-menu permissions are stored in the `role` model; menu-level enforcement is currently partial (48/81 route files write-gated, `MENU_ENFORCED_ROUTES` empty) — see `FG-SEC-01`.

Authorization itself comes from the server-resolved `req.authContext` (`utils/authContext.js`, `utils/tenantScope.js`), never from JWT claims, cookies or request store IDs. With `AUTHZ_OWNER_V2` on, the owner → tenant → outlet hierarchy (`utils/ownerRoles.js`) uses the canonical roles `owner`, `admin`, `kasir`, `staff` plus `platform_admin`; the legacy aliases `tenant_admin`, `store_admin` and `cashier` map onto them. The database allows at most one active owner per tenant, and writes on an outlet without a tenant are refused with `422 STORE_TENANT_REQUIRED`.

---

## Database Models

128 Sequelize models covering:

| Domain | Models |
|--------|--------|
| **Users & Auth** | user, role |
| **Store** | location |
| **Products** | product, category, product_batch, product_store_price, product_store_stock |
| **Orders** | order, order_item, order_status, checkout, transaction |
| **Tables** | table, reservation |
| **Members** | member, memberTier, member_point_history |
| **Finance** | type_payment, discount, taxConfig, cashRegister, expense, expenseCategory, accounts_receivable, ar_payment |
| **Inventory** | stockHistory, stockOpname, stockOpnameItem, stock_transfer, stock_transfer_item |
| **Procurement** | supplier, purchaseOrder, purchaseOrderItem, purchasePayment, purchase_return, purchase_return_item |
| **Returns** | sales_return, sales_return_item |
| **Production** | bom_header, bom_line, productionOrder, goodsReceipt, goodsReceiptItem, ingredient, ingredientCategory |
| **People** | employee, department, position |
| **Settings** | shift, invoice_setting, social_media, currency, taxConfig |
| **Tenancy** | tenant, tenantMembership, platformAdmin |
| **Laundry** | laundry_order (1:1 with order), laundry_status_history, laundry_turnaround |
| **Bakery** | bakery_order (1:1 with order), bakery_status_history |
| **Salon** | salon_appointment, salon_appointment_item, salon_appointment_event, salon_availability, salon_time_off, salon_staff_profile, salon_staff_skill, salon_staff_commission, salon_queue_ticket, salon_order |
| **System** | notification, auditLog, best_selling, daily_report, dailySummary, splitBill, station_dapur |

---

## Socket.IO Events

Socket.IO starts only on a long-running server (`if (!process.env.VERCEL)` in `api/index.js`). **On Vercel there is no socket server**; FE KDS/queue screens fall back to polling. Clients join `store-<id>` / `kitchen-<id>` rooms (numeric store ids only; a rejected join gets `join-rejected`).

| Room | Events |
|------|--------|
| `kitchen-<id>` (mirrored to `kitchen-all`) | `new-order`, `order-updated`, `item-status-updated` |
| `store-<id>` | `new-notification`, `new-notification-global`, `queue:created/updated/statusChanged/deleted`, `waiter-request:new/statusChanged`, `promo:created/updated/activated/expired/statusChanged/used/deleted`, `new-delivery-order`, `delivery-assigned`, `delivery-status-updated`, `delivery-cancelled`, `shift:membersChanged`, `shift:membersRemoved`, `shift:swapped`, `employee:shiftChanged` |

---

## Deployment

| Branch | Environment | Host |
|--------|-------------|------|
| `development` | **UAT** | Vercel serverless: API https://api-bisa-nota.vercel.app, FE https://bisa-nota-demo.vercel.app |
| `master` | **Production** | Railway (GitHub deployment environment `juragan kasir / production`) |

- **Migrations:** a PR that adds a migration batch needs that batch run on the target database **before** it is merged. The ORM selects every model column, so code that reaches a database without the new columns returns 500. See `RELEASING.md` and `npm run check:production-schema`.
- **Crons (UAT):** 6 daily jobs in `vercel.json` (`0 0 * * *` UTC) call `/internal/*` with `CRON_SECRET`: accounting outbox drain, QR order expiry, backup, recurring expenses, shift-swap expiry, AP reminders.
- **Schedulers (production):** `.github/workflows/scheduler.yml` on `master` calls `PROD_API_URL/internal/accounting-outbox/drain` and `/internal/qr-orders/expire` every 5 minutes.
- **CI**: `.github/workflows/ci.yml` runs on push/PR to `master` and `development`: Jest against Postgres 16 on Node 20/22, plus `npx eslint api/ utils/ --max-warnings 0`. There is no `lint` script, so run that ESLint command and `npm test` (sharded Jest, `scripts/run-tests-sharded.js`) locally before pushing.

---

## Related

- [Frontend App](../FE-POS-App/README.md)
- [API Documentation](./API_DOCUMENTATION.md) (request/response examples; see the coverage note above)
- [API Response Contracts — ERP/Akuntansi](./docs/api-response-contracts.md) (envelope, error codes, response shapes untuk FE)
