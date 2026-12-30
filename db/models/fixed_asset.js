'use strict'
const { attachStoreTenant } = require('../../utils/storeTenant')

// Something the outlet uses for years (api/service/fixedAssetService).
module.exports = (sequelize, DataTypes) => {
  const model = sequelize.define(
    'fixed_asset',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { type: DataTypes.INTEGER, allowNull: false },
      date: { type: DataTypes.DATEONLY, allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'active' },
      notes: { type: DataTypes.STRING(500) },
      idempotencyKey: { type: DataTypes.STRING(255), allowNull: false },
      createdBy: { type: DataTypes.INTEGER },
      name: { type: DataTypes.STRING(100), allowNull: false },
      price: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
      // Empty = never written off (land).
      lifeMonths: { type: DataTypes.INTEGER },
      monthsBooked: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      // 'cash' | 'bank' | 'owner' (own pocket) | 'opening' (in the opening balance)
      paidFrom: { type: DataTypes.STRING(10), allowNull: false },
      disposedDate: { type: DataTypes.DATEONLY },
      proceeds: { type: DataTypes.DECIMAL(15, 2) },
      proceedsTo: { type: DataTypes.STRING(10) }
    },
    { freezeTableName: true, tableName: 'fixed_asset' }
  )

  return attachStoreTenant(model)
}
