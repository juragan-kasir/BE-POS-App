'use strict'

// DR-33 (BA §35.16, BR-ORG-008…013) — demo tenants expire. Adds
// tenant.demoExpiresAt: the instant a demo tenant stops working. NULL = no
// end (every row from before DR-33 and every non-demo tenant). Additive and
// replay-safe: guarded by a schema probe, so a re-run is a no-op.
//
// Batch B36. The tenant model reads the column, so B36 must run on a
// database BEFORE this code deploys there (AGENTS.md rule 4).

module.exports = {
  async up(queryInterface, Sequelize) {
    const tenant = await queryInterface.describeTable('tenant')
    if (!tenant.demoExpiresAt) {
      await queryInterface.addColumn('tenant', 'demoExpiresAt', {
        type: Sequelize.DATE,
        allowNull: true
      })
    }
  },

  async down(queryInterface) {
    const tenant = await queryInterface.describeTable('tenant')
    if (tenant.demoExpiresAt) await queryInterface.removeColumn('tenant', 'demoExpiresAt')
  }
}
