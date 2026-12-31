'use strict'

// Batch B52. Demo sign-ups from the website (DR-36 stage 6, BR-DEMO-001…003).
// New table only; replay-safe.

const TABLE = 'demo_signup'
// Rows that hold a demo (or a place in the queue): one per email and phone.
const HOLDING = `"status" IN ('WAITING', 'APPROVED', 'ACTIVE')`

module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables()
    if (tables.includes(TABLE)) return
    const stamp = {
      allowNull: false,
      type: Sequelize.DATE,
      defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
    }
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.createTable(
        TABLE,
        {
          id: {
            allowNull: false,
            autoIncrement: true,
            primaryKey: true,
            type: Sequelize.INTEGER
          },
          businessType: { allowNull: false, type: Sequelize.STRING(20) },
          businessName: { allowNull: false, type: Sequelize.STRING(100) },
          fullName: { allowNull: false, type: Sequelize.STRING(100) },
          email: { allowNull: false, type: Sequelize.STRING(100) },
          phone: { allowNull: false, type: Sequelize.STRING(20) },
          // Module keys the visitor picked; null = the default plan.
          modules: { type: Sequelize.JSONB },
          lang: {
            allowNull: false,
            type: Sequelize.STRING(2),
            defaultValue: 'id'
          },
          status: {
            allowNull: false,
            type: Sequelize.STRING(10),
            defaultValue: 'PENDING'
          },
          tokenHash: {
            allowNull: false,
            unique: true,
            type: Sequelize.STRING(64)
          },
          tokenExpiresAt: { allowNull: false, type: Sequelize.DATE },
          tenantId: {
            type: Sequelize.INTEGER,
            references: { model: 'tenant', key: 'id' },
            onDelete: 'SET NULL'
          },
          createdAt: stamp,
          updatedAt: stamp
        },
        { transaction }
      )
      for (const sql of [
        `CREATE UNIQUE INDEX "uq_demo_signup_email" ON "${TABLE}" ("email") WHERE ${HOLDING}`,
        `CREATE UNIQUE INDEX "uq_demo_signup_phone" ON "${TABLE}" ("phone") WHERE ${HOLDING}`,
        `CREATE UNIQUE INDEX "uq_demo_signup_tenant" ON "${TABLE}" ("tenantId") WHERE "tenantId" IS NOT NULL`,
        `CREATE INDEX "ix_demo_signup_created" ON "${TABLE}" ("createdAt")`
      ])
        await queryInterface.sequelize.query(sql, { transaction })
    })
  },

  async down(queryInterface) {
    await queryInterface.dropTable(TABLE)
  }
}
