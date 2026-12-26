'use strict'

// Batch B46. Discarded ingredients (stale, broken, left over) lower the
// profit. wasteValue is the rupiah value of the discarded quantity at the
// average cost of that moment; NULL = the row is not waste. Undoing a waste
// adds a row with the negative value, so both days keep their own figures.
//
// Additive and guarded (add-if-missing): replay-safe.

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('stock_history')
    if (!table.wasteValue) {
      await queryInterface.addColumn('stock_history', 'wasteValue', {
        type: Sequelize.BIGINT,
        allowNull: true
      })
    }
    await queryInterface.sequelize.query(
      'CREATE INDEX IF NOT EXISTS "stock_history_waste_idx" ON "stock_history" ("store", "createdAt") WHERE "wasteValue" IS NOT NULL'
    )
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS "stock_history_waste_idx"')
    await queryInterface.removeColumn('stock_history', 'wasteValue')
  }
}
