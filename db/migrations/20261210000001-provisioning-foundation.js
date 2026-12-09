'use strict'

// VC-01 G1 (V1 vertical gap register §4) — atomic tenant provisioning needs
// two things the schema did not have yet:
//
//   1. tenant.isDemo — the provisioning payload marks demo tenants; the
//      platform tenant list (G4) reads it back.
//   2. provisioning_idempotency — the provision response contains a one-time
//      password, so a repeated Idempotency-Key must replay from a stored
//      result (tenant/outlet/owner ids) WITHOUT storing the credential. The
//      existing per-domain idempotency columns cannot hold a tenant result,
//      so a small side table is added here.
//
// Additive and replay-safe: both steps are guarded by a schema probe, so a
// re-run (or a DB that already has them from another path) is a no-op.

module.exports = {
  async up(queryInterface, Sequelize) {
    const tenant = await queryInterface.describeTable('tenant')
    if (!tenant.isDemo) {
      await queryInterface.addColumn('tenant', 'isDemo', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false
      })
    }

    let hasTable = true
    try {
      await queryInterface.describeTable('provisioning_idempotency')
    } catch {
      hasTable = false
    }
    if (!hasTable) {
      await queryInterface.createTable('provisioning_idempotency', {
        id: {
          type: Sequelize.INTEGER,
          autoIncrement: true,
          primaryKey: true,
          allowNull: false
        },
        idempotencyKey: {
          type: Sequelize.STRING(255),
          allowNull: false,
          unique: true
        },
        // sha256 of the normalized request payload. Stored instead of the
        // response so credentials are never persisted.
        requestHash: {
          type: Sequelize.STRING(64),
          allowNull: false
        },
        tenantId: { type: Sequelize.INTEGER, allowNull: false },
        outletId: { type: Sequelize.INTEGER, allowNull: false },
        ownerId: { type: Sequelize.INTEGER, allowNull: false },
        createdAt: { type: Sequelize.DATE, allowNull: false },
        updatedAt: { type: Sequelize.DATE, allowNull: false }
      })
    }
  },

  async down(queryInterface) {
    let hasTable = true
    try {
      await queryInterface.describeTable('provisioning_idempotency')
    } catch {
      hasTable = false
    }
    if (hasTable) await queryInterface.dropTable('provisioning_idempotency')

    const tenant = await queryInterface.describeTable('tenant')
    if (tenant.isDemo) await queryInterface.removeColumn('tenant', 'isDemo')
  }
}
