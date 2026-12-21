'use strict'

// DR-34 (BA §35.17, BR-ENT-003/004) — modules per customer. Adds
// tenant.plan ('small' | 'medium' | 'full') and tenant.moduleOverrides
// ({ "<module key>": true|false }). Both NULL = a tenant from before DR-34 =
// every module on, so existing rows keep working unchanged. Additive and
// replay-safe: guarded by a schema probe, so a re-run is a no-op.
//
// Batch B38 (B37 is reserved for Booking, DR-32). The tenant model reads both
// columns, so B38 must run on a database BEFORE this code deploys there
// (AGENTS.md rule 4).

module.exports = {
  async up(queryInterface, Sequelize) {
    const tenant = await queryInterface.describeTable('tenant')
    if (!tenant.plan) {
      await queryInterface.addColumn('tenant', 'plan', { type: Sequelize.STRING(20), allowNull: true })
    }
    if (!tenant.moduleOverrides) {
      await queryInterface.addColumn('tenant', 'moduleOverrides', { type: Sequelize.JSONB, allowNull: true })
    }
  },

  async down(queryInterface) {
    const tenant = await queryInterface.describeTable('tenant')
    if (tenant.moduleOverrides) await queryInterface.removeColumn('tenant', 'moduleOverrides')
    if (tenant.plan) await queryInterface.removeColumn('tenant', 'plan')
  }
}
