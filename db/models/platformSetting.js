'use strict'

// Settings of the platform itself, one row per section (B51). Shapes and
// defaults: api/service/platformSettings.js. Never a place for secrets.
module.exports = (sequelize, DataTypes) =>
  sequelize.define(
    'platformSetting',
    {
      section: {
        allowNull: false,
        primaryKey: true,
        type: DataTypes.STRING(30)
      },
      value: { allowNull: false, type: DataTypes.JSONB },
      // Goes up by one on every change; a form that loaded an older one gets 409.
      version: { allowNull: false, type: DataTypes.INTEGER, defaultValue: 0 },
      updatedBy: { type: DataTypes.STRING(255) }
    },
    {
      freezeTableName: true,
      modelName: 'platformSetting',
      tableName: 'platform_setting'
    }
  )
