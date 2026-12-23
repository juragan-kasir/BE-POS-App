'use strict'

// Owner PIN of an F&B / Retail outlet (FL-13). Adds location.posSettings
// ({ ownerPinHash, … }), the same shape laundrySettings / salonSettings use
// for their PIN. NULL = no PIN set, so existing rows keep working unchanged.
// Additive and replay-safe.
//
// Batch B41. The location model reads this column, so B41 must run on a
// database BEFORE this code deploys there (AGENTS.md rule 4).

module.exports = {
  async up(queryInterface, Sequelize) {
    const location = await queryInterface.describeTable('location')
    if (!location.posSettings) {
      await queryInterface.addColumn('location', 'posSettings', { type: Sequelize.JSONB, allowNull: true })
    }
  },

  async down(queryInterface) {
    const location = await queryInterface.describeTable('location')
    if (location.posSettings) await queryInterface.removeColumn('location', 'posSettings')
  }
}
