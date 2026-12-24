'use strict'

// Booking domain (batch B43). Plan: docs/product/booking/BOOKING-BE-PLAN.md
// §4–6, rules: BOOKING-BA.md (BR-BKG-*, DR-BKG-*).
//
// Additive and guarded (add-if-missing), so it is replay-safe and can run on
// the test DB from scripts/setup-test-db.js.
//
// 1. btree_gist, for the double-booking exclusion constraint.
// 2. tenant.bookingSettings JSONB { profile, dpPercentDefault,
//    cancelCutoffHours, holdHours }.
// 3. booking* tables, every one tenantId NOT NULL. Statuses are STRING +
//    CHECK, not ENUM (B15 incident). booking_resource_slot carries
//      EXCLUDE USING gist ("resourceId" WITH =, tstzrange("slotStart","slotEnd") WITH &&)
//      WHERE (blocking)
//    so the database, not the controller, refuses a double booking
//    (BR-BKG-004). slotStart/slotEnd include the resource buffers.
//    booking_status_history is append-only (BR-BKG-018): a trigger refuses
//    UPDATE/DELETE unless the session sets booking.ledger_maintenance.

const STATUSES = "'draft','pending_payment','confirmed','in_progress','completed','cancelled','no_show','expired'"

const id = (S) => ({ allowNull: false, autoIncrement: true, primaryKey: true, type: S.INTEGER })
const fk = (S, model, { allowNull = false, onDelete = 'RESTRICT' } = {}) => ({
  allowNull,
  type: S.INTEGER,
  references: { model, key: 'id' },
  onUpdate: 'CASCADE',
  onDelete
})
const money = (S, extra = {}) => ({ allowNull: false, type: S.BIGINT, defaultValue: 0, ...extra })
const createdAt = (S) => ({ allowNull: false, type: S.DATE, defaultValue: S.literal('CURRENT_TIMESTAMP') })
const stamps = (S, { paranoid = true } = {}) => ({
  createdAt: createdAt(S),
  updatedAt: createdAt(S),
  ...(paranoid ? { deletedAt: { type: S.DATE } } : {})
})

const BOOKING_TABLES = [
  'booking_payment',
  'booking_status_history',
  'booking_resource_slot',
  'booking_item',
  'booking',
  'booking_package',
  'booking_resource_availability',
  'booking_resource'
]

module.exports = {
  async up(queryInterface, Sequelize) {
    const q = (sql) => queryInterface.sequelize.query(sql)
    await q('CREATE EXTENSION IF NOT EXISTS btree_gist')

    const tenantColumns = await queryInterface.describeTable('tenant')
    if (!tenantColumns.bookingSettings) {
      await queryInterface.addColumn('tenant', 'bookingSettings', { type: Sequelize.JSONB, allowNull: true })
    }

    const tables = await queryInterface.showAllTables()
    const create = async (name, columns, after) => {
      if (tables.includes(name)) return
      await queryInterface.createTable(name, columns)
      for (const sql of after) await q(sql)
    }

    await create('booking_resource', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      store: fk(Sequelize, 'location'),
      type: { allowNull: false, type: Sequelize.STRING(10) },
      name: { allowNull: false, type: Sequelize.STRING(80) },
      code: { type: Sequelize.STRING(20) },
      color: { allowNull: false, type: Sequelize.STRING(7), defaultValue: '#059669' },
      active: { allowNull: false, type: Sequelize.BOOLEAN, defaultValue: true },
      bufferBeforeMin: { allowNull: false, type: Sequelize.INTEGER, defaultValue: 0 },
      bufferAfterMin: { allowNull: false, type: Sequelize.INTEGER, defaultValue: 0 },
      userId: fk(Sequelize, 'user', { allowNull: true, onDelete: 'SET NULL' }),
      createdBy: { type: Sequelize.INTEGER },
      modifiedBy: { type: Sequelize.INTEGER },
      ...stamps(Sequelize)
    }, [
      `ALTER TABLE "booking_resource" ADD CONSTRAINT "booking_resource_type_check" CHECK (type IN ('person','unit','venue'))`,
      `ALTER TABLE "booking_resource" ADD CONSTRAINT "booking_resource_buffer_check" CHECK ("bufferBeforeMin" >= 0 AND "bufferAfterMin" >= 0)`,
      'CREATE UNIQUE INDEX "uq_booking_resource_store_code" ON "booking_resource" ("store", LOWER("code")) WHERE "code" IS NOT NULL AND "deletedAt" IS NULL',
      'CREATE INDEX "booking_resource_tenant_store_idx" ON "booking_resource" ("tenantId", "store")'
    ])

    await create('booking_resource_availability', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      resourceId: fk(Sequelize, 'booking_resource', { onDelete: 'CASCADE' }),
      dayOfWeek: { allowNull: false, type: Sequelize.SMALLINT },
      startTime: { allowNull: false, type: Sequelize.TIME },
      endTime: { allowNull: false, type: Sequelize.TIME },
      available: { allowNull: false, type: Sequelize.BOOLEAN, defaultValue: true },
      ...stamps(Sequelize, { paranoid: false })
    }, [
      `ALTER TABLE "booking_resource_availability" ADD CONSTRAINT "booking_resource_availability_window_check" CHECK ("dayOfWeek" BETWEEN 0 AND 6 AND "endTime" > "startTime")`,
      'CREATE INDEX "booking_resource_availability_resource_idx" ON "booking_resource_availability" ("resourceId", "dayOfWeek")'
    ])

    await create('booking_package', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      name: { allowNull: false, type: Sequelize.STRING(80) },
      category: { allowNull: false, type: Sequelize.STRING(20) },
      pricingMode: { allowNull: false, type: Sequelize.STRING(10), defaultValue: 'fixed' },
      basePrice: money(Sequelize),
      depositType: { allowNull: false, type: Sequelize.STRING(10), defaultValue: 'percent' },
      depositValue: money(Sequelize),
      durationMin: { allowNull: false, type: Sequelize.INTEGER, defaultValue: 0 },
      active: { allowNull: false, type: Sequelize.BOOLEAN, defaultValue: true },
      description: { type: Sequelize.STRING(500) },
      createdBy: { type: Sequelize.INTEGER },
      modifiedBy: { type: Sequelize.INTEGER },
      ...stamps(Sequelize)
    }, [
      `ALTER TABLE "booking_package" ADD CONSTRAINT "booking_package_values_check" CHECK ("pricingMode" IN ('fixed','per_hour','per_day') AND "depositType" IN ('percent','fixed') AND "basePrice" >= 0 AND "depositValue" >= 0 AND "durationMin" >= 0 AND ("depositType" <> 'percent' OR "depositValue" <= 100))`,
      'CREATE INDEX "booking_package_tenant_idx" ON "booking_package" ("tenantId")'
    ])

    await create('booking', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      store: fk(Sequelize, 'location'),
      code: { allowNull: false, type: Sequelize.STRING(30) },
      source: { allowNull: false, type: Sequelize.STRING(10), defaultValue: 'admin' },
      status: { allowNull: false, type: Sequelize.STRING(20) },
      memberId: fk(Sequelize, 'member', { allowNull: true, onDelete: 'SET NULL' }),
      customerName: { allowNull: false, type: Sequelize.STRING(80) },
      customerPhone: { allowNull: false, type: Sequelize.STRING(20) },
      customerAddress: { type: Sequelize.STRING(255) },
      startAt: { allowNull: false, type: Sequelize.DATE },
      endAt: { allowNull: false, type: Sequelize.DATE },
      holdUntil: { type: Sequelize.DATE },
      notes: { type: Sequelize.STRING(500) },
      subtotal: money(Sequelize),
      discount: money(Sequelize),
      total: money(Sequelize),
      depositAmount: money(Sequelize),
      paidAmount: money(Sequelize),
      cancelReason: { type: Sequelize.STRING(200) },
      cancelActor: { type: Sequelize.STRING(10) },
      idempotencyKey: { type: Sequelize.STRING(100) },
      requestHash: { type: Sequelize.STRING(64) },
      createdBy: { type: Sequelize.INTEGER },
      modifiedBy: { type: Sequelize.INTEGER },
      ...stamps(Sequelize)
    }, [
      `ALTER TABLE "booking" ADD CONSTRAINT "booking_status_check" CHECK (status IN (${STATUSES}))`,
      `ALTER TABLE "booking" ADD CONSTRAINT "booking_cancel_actor_check" CHECK ("cancelActor" IS NULL OR "cancelActor" IN ('customer','store'))`,
      `ALTER TABLE "booking" ADD CONSTRAINT "booking_range_check" CHECK ("endAt" > "startAt")`,
      `ALTER TABLE "booking" ADD CONSTRAINT "booking_money_check" CHECK (subtotal >= 0 AND discount >= 0 AND total = subtotal - discount AND total >= 0 AND "depositAmount" BETWEEN 0 AND total AND "paidAmount" BETWEEN 0 AND total)`,
      'CREATE UNIQUE INDEX "uq_booking_tenant_idempotency" ON "booking" ("tenantId", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL',
      'CREATE UNIQUE INDEX "uq_booking_store_code" ON "booking" ("store", "code")',
      'CREATE INDEX "booking_store_start_idx" ON "booking" ("store", "startAt") WHERE "deletedAt" IS NULL',
      `CREATE INDEX "booking_hold_idx" ON "booking" ("tenantId", "holdUntil") WHERE status = 'pending_payment' AND "deletedAt" IS NULL`
    ])

    await create('booking_item', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      bookingId: fk(Sequelize, 'booking', { onDelete: 'CASCADE' }),
      packageId: fk(Sequelize, 'booking_package', { allowNull: true, onDelete: 'SET NULL' }),
      name: { allowNull: false, type: Sequelize.STRING(150) },
      qty: { allowNull: false, type: Sequelize.INTEGER },
      unitPrice: money(Sequelize),
      totalPrice: money(Sequelize),
      ...stamps(Sequelize, { paranoid: false })
    }, [
      `ALTER TABLE "booking_item" ADD CONSTRAINT "booking_item_values_check" CHECK (qty > 0 AND "unitPrice" >= 0 AND "totalPrice" = qty * "unitPrice")`,
      'CREATE INDEX "booking_item_booking_idx" ON "booking_item" ("bookingId")'
    ])

    await create('booking_resource_slot', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      bookingId: fk(Sequelize, 'booking', { onDelete: 'CASCADE' }),
      resourceId: fk(Sequelize, 'booking_resource'),
      slotStart: { allowNull: false, type: Sequelize.DATE },
      slotEnd: { allowNull: false, type: Sequelize.DATE },
      blocking: { allowNull: false, type: Sequelize.BOOLEAN, defaultValue: false },
      ...stamps(Sequelize, { paranoid: false })
    }, [
      `ALTER TABLE "booking_resource_slot" ADD CONSTRAINT "booking_resource_slot_range_check" CHECK ("slotEnd" > "slotStart")`,
      `ALTER TABLE "booking_resource_slot" ADD CONSTRAINT "booking_resource_slot_no_double_booking" EXCLUDE USING gist ("resourceId" WITH =, tstzrange("slotStart", "slotEnd") WITH &&) WHERE (blocking)`,
      'CREATE UNIQUE INDEX "uq_booking_resource_slot" ON "booking_resource_slot" ("bookingId", "resourceId")'
    ])

    await create('booking_status_history', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      bookingId: fk(Sequelize, 'booking'),
      event: { allowNull: false, type: Sequelize.STRING(20) },
      fromStatus: { type: Sequelize.STRING(20) },
      toStatus: { allowNull: false, type: Sequelize.STRING(20) },
      reason: { type: Sequelize.STRING(200) },
      meta: { type: Sequelize.JSONB },
      actorUserId: { type: Sequelize.INTEGER },
      createdAt: createdAt(Sequelize)
    }, [
      `ALTER TABLE "booking_status_history" ADD CONSTRAINT "booking_status_history_event_check" CHECK (event IN ('created','transition','reschedule','edit','payment','refund','delete') AND "toStatus" IN (${STATUSES}))`,
      'CREATE INDEX "booking_status_history_booking_idx" ON "booking_status_history" ("bookingId", id)',
      `CREATE OR REPLACE FUNCTION booking_status_history_immutable() RETURNS trigger AS $$
       BEGIN
         IF current_setting('booking.ledger_maintenance', true) = 'on' THEN
           RETURN COALESCE(NEW, OLD);
         END IF;
         RAISE EXCEPTION 'booking_status_history is append-only (BR-BKG-018)';
       END
       $$ LANGUAGE plpgsql`,
      `CREATE TRIGGER booking_status_history_immutable BEFORE UPDATE OR DELETE ON "booking_status_history"
       FOR EACH ROW EXECUTE FUNCTION booking_status_history_immutable()`
    ])

    await create('booking_payment', {
      id: id(Sequelize),
      tenantId: fk(Sequelize, 'tenant'),
      bookingId: fk(Sequelize, 'booking'),
      kind: { allowNull: false, type: Sequelize.STRING(10) },
      method: { allowNull: false, type: Sequelize.STRING(10) },
      amount: { allowNull: false, type: Sequelize.BIGINT },
      status: { allowNull: false, type: Sequelize.STRING(10), defaultValue: 'paid' },
      reference: { type: Sequelize.STRING(60) },
      note: { type: Sequelize.STRING(200) },
      paidAt: { type: Sequelize.DATE },
      actorUserId: { type: Sequelize.INTEGER },
      idempotencyKey: { type: Sequelize.STRING(100) },
      requestHash: { type: Sequelize.STRING(64) },
      ...stamps(Sequelize, { paranoid: false })
    }, [
      `ALTER TABLE "booking_payment" ADD CONSTRAINT "booking_payment_values_check" CHECK (kind IN ('deposit','balance','refund') AND method IN ('cash','qris','transfer','card','other') AND amount > 0 AND status IN ('pending','paid','failed','expired','refunded'))`,
      'CREATE UNIQUE INDEX "uq_booking_payment_idempotency" ON "booking_payment" ("bookingId", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL',
      'CREATE INDEX "booking_payment_booking_idx" ON "booking_payment" ("bookingId", id)'
    ])
  },

  // Refuses (no DDL) while any booking row exists: dropping would lose
  // bookings and payments. tenant.bookingSettings stays (nullable, unread once
  // the code is rolled back).
  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql)
    const tables = await queryInterface.showAllTables()
    for (const name of BOOKING_TABLES) {
      if (!tables.includes(name)) continue
      const [[{ n }]] = await q(`SELECT COUNT(*)::int AS n FROM "${name}"`)
      if (n > 0) throw new Error(`[booking-domain down] ${name} has ${n} rows; refusing to drop booking tables`)
    }
    for (const name of BOOKING_TABLES) {
      if (tables.includes(name)) await q(`DROP TABLE IF EXISTS "${name}" CASCADE`)
    }
    await q('DROP FUNCTION IF EXISTS booking_status_history_immutable()')
  }
}
