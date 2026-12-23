'use strict'

// CON-9A: a one-time link with which an owner sets their own password. The
// raw token exists only in the link itself; the row keeps its sha256.
module.exports = (sequelize, DataTypes) =>
  sequelize.define(
    'passwordLink',
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
      userId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: { model: 'user', key: 'id' },
        onDelete: 'CASCADE'
      },
      tenantId: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: { model: 'tenant', key: 'id' },
        onDelete: 'CASCADE'
      },
      tokenHash: { type: DataTypes.STRING(64), allowNull: false },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
      // Set when the link was used, or closed by a newer link or a reset.
      usedAt: { type: DataTypes.DATE, allowNull: true },
      createdBy: { type: DataTypes.INTEGER, allowNull: true }
    },
    {
      paranoid: false,
      freezeTableName: true,
      tableName: 'password_link',
      indexes: [
        { name: 'uq_password_link_token_hash', unique: true, fields: ['tokenHash'] },
        { name: 'ix_password_link_user', fields: ['userId'] }
      ]
    }
  )
