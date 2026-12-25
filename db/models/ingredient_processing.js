'use strict'
const { attachStoreTenant } = require('../../utils/storeTenant')

// One processing run: ingredients in, other ingredients out, with the
// quantities that really came out (api/service/ingredientProcessingService).
module.exports = (sequelize, DataTypes) => {
  const number = (name, type) => ({
    type,
    allowNull: false,
    defaultValue: 0,
    get() {
      return Number(this.getDataValue(name))
    }
  })
  const Processing = sequelize.define(
    'ingredient_processing',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { type: DataTypes.INTEGER, allowNull: false },
      processNo: { type: DataTypes.STRING(40), allowNull: false },
      processDate: { type: DataTypes.DATEONLY, allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'completed' },
      materialCost: number('materialCost', DataTypes.DECIMAL(20, 8)),
      extraCost: number('extraCost', DataTypes.BIGINT),
      // [{ name, amount }]
      extraCosts: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
      notes: { type: DataTypes.STRING(500) },
      idempotencyKey: { type: DataTypes.STRING(100) },
      requestHash: { type: DataTypes.STRING(64) },
      cancelReason: { type: DataTypes.STRING(200) },
      cancelledAt: { type: DataTypes.DATE },
      cancelledBy: { type: DataTypes.INTEGER },
      createdBy: { type: DataTypes.INTEGER }
    },
    { freezeTableName: true, tableName: 'ingredient_processing' }
  )

  Processing.associate = (models) => {
    Processing.hasMany(models.ingredient_processing_line, { foreignKey: 'processingId', as: 'lines' })
    Processing.belongsTo(models.location, { foreignKey: 'store', as: 'storeData' })
  }

  return attachStoreTenant(Processing)
}
