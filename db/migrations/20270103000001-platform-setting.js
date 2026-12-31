'use strict'

// Batch B51. Settings of the platform itself (plan prices, contact, e-mail
// identity, demo limits): one row per section. New table only; replay-safe.

const TABLE = 'platform_setting'

module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables()
    if (tables.includes(TABLE)) return
    const stamp = {
      allowNull: false,
      type: Sequelize.DATE,
      defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
    }
    await queryInterface.createTable(TABLE, {
      section: {
        allowNull: false,
        primaryKey: true,
        type: Sequelize.STRING(30)
      },
      value: { allowNull: false, type: Sequelize.JSONB },
      version: { allowNull: false, type: Sequelize.INTEGER, defaultValue: 0 },
      updatedBy: { type: Sequelize.STRING(255) },
      createdAt: stamp,
      updatedAt: stamp
    })
  },

  async down(queryInterface) {
    await queryInterface.dropTable(TABLE)
  }
}
