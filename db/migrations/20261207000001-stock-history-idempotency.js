'use strict'

// G-13 (register §2 P2) — retry-safe manual stock adjustments.
//
// The POS product adjustment (POST /pos/adjust) and the ingredient
// adjustment (PUT /ingredient/adjust-stock/:id) both moved stock on every
// request: a flaky-network retry, a double tap or a browser resend applied
// the delta twice. Both write one stock_history row per adjustment, so the
// row carries the client key and a partial unique index scoped to the store
// serialises two concurrent same-key requests — the exact pattern already
// used by goods_receipt (20261001000003), purchase_payment
// (20260904000006) and stock_transfer (20261006000001).
//
// The fast path lives in the controllers; this index is the concurrency
// backstop (without it both racers insert and stock moves twice). Nullable:
// legacy and non-adjustment history rows keep no key.

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('stock_history')
    if (!table.idempotencyKey) {
      await queryInterface.addColumn('stock_history', 'idempotencyKey', {
        type: Sequelize.STRING,
        allowNull: true
      })
    }
    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS stock_history_store_idempotency_unique
      ON "stock_history" ("store", "idempotencyKey")
      WHERE "idempotencyKey" IS NOT NULL
    `)
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      'DROP INDEX IF EXISTS stock_history_store_idempotency_unique'
    )
    const table = await queryInterface.describeTable('stock_history')
    if (table.idempotencyKey) {
      await queryInterface.removeColumn('stock_history', 'idempotencyKey')
    }
  }
}
