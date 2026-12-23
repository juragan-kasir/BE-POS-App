'use strict'

// CON-9A — one-time links with which an owner sets their own password. Only
// the sha256 of the token is stored. Additive and replay-safe: guarded by a
// table probe, so a re-run is a no-op.
//
// Batch B39. An owner password reset also clears open links, so B39 must run
// on a database BEFORE this code deploys there (AGENTS.md rule 4).

const TABLE = 'password_link'

const tableExists = async (queryInterface) => {
  const [rows] = await queryInterface.sequelize.query(`SELECT to_regclass('"${TABLE}"') AS t`)
  return rows[0].t != null
}

module.exports = {
  async up(queryInterface, Sequelize) {
    if (await tableExists(queryInterface)) return
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.createTable(
        TABLE,
        {
          id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
          userId: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'user', key: 'id' },
            onDelete: 'CASCADE'
          },
          tenantId: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'tenant', key: 'id' },
            onDelete: 'CASCADE'
          },
          tokenHash: { type: Sequelize.STRING(64), allowNull: false },
          expiresAt: { type: Sequelize.DATE, allowNull: false },
          usedAt: { type: Sequelize.DATE, allowNull: true },
          createdBy: { type: Sequelize.INTEGER, allowNull: true },
          createdAt: { type: Sequelize.DATE, allowNull: false },
          updatedAt: { type: Sequelize.DATE, allowNull: false }
        },
        { transaction }
      )
      await queryInterface.addIndex(TABLE, ['tokenHash'], {
        name: 'uq_password_link_token_hash',
        unique: true,
        transaction
      })
      await queryInterface.addIndex(TABLE, ['userId'], { name: 'ix_password_link_user', transaction })
    })
  },

  async down(queryInterface) {
    if (await tableExists(queryInterface)) await queryInterface.dropTable(TABLE)
  }
}
