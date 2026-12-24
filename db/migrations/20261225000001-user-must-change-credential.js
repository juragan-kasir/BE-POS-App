'use strict'

// CON-2 (G7) — a server-generated owner password must be changed on first
// login. Adds user.mustChangePassword (default false for existing accounts).
// Additive and replay-safe: guarded by a schema probe.
//
// Batch B42. The user model selects the column on every authenticated
// request, so B42 must run on a database BEFORE this code deploys there
// (AGENTS.md rule 4).

module.exports = {
  async up(queryInterface, Sequelize) {
    const user = await queryInterface.describeTable('user')
    if (!user.mustChangePassword) {
      await queryInterface.addColumn('user', 'mustChangePassword', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false
      })
    }
  },

  async down(queryInterface) {
    const user = await queryInterface.describeTable('user')
    if (user.mustChangePassword) await queryInterface.removeColumn('user', 'mustChangePassword')
  }
}
