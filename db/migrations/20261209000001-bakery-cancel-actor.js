'use strict'

// VB-03 (V1 vertical gap register §4) — who cancelled a bakery pre-order,
// DR-BKY-11. A cancellation by the customer keeps the DP (hangus); a
// cancellation by the store must return it. The actor is recorded on the
// pre-order so the DP-refund obligation stays visible after the fact.
//
// Additive and nullable: existing rows, the other verticals and the POS order
// itself are untouched, and the migration replays safely.

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('bakery_order')
    if (!table.cancelActor) {
      await queryInterface.addColumn('bakery_order', 'cancelActor', {
        type: Sequelize.STRING(10),
        allowNull: true
      })
    }
  },

  async down(queryInterface) {
    const table = await queryInterface.describeTable('bakery_order')
    if (table.cancelActor) {
      await queryInterface.removeColumn('bakery_order', 'cancelActor')
    }
  }
}
