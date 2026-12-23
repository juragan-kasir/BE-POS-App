'use strict'

// A tenant can be registered without an outlet; its owner adds the outlets
// later. provisioning_idempotency.outletId therefore becomes nullable.
// Batch B40. Code before this change keeps working after it.

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.changeColumn('provisioning_idempotency', 'outletId', {
      type: Sequelize.INTEGER,
      allowNull: true
    })
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.sequelize.query('DELETE FROM provisioning_idempotency WHERE "outletId" IS NULL')
    await queryInterface.changeColumn('provisioning_idempotency', 'outletId', {
      type: Sequelize.INTEGER,
      allowNull: false
    })
  }
}
