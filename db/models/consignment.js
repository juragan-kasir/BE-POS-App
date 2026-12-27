'use strict'
const { attachStoreTenant } = require('../../utils/storeTenant')

// Goods someone else leaves here to be sold (api/service/consignmentService).
module.exports = (sequelize, DataTypes) => {
  const Consignment = sequelize.define(
    'consignment',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { type: DataTypes.INTEGER, allowNull: false },
      consignNo: { type: DataTypes.STRING(40), allowNull: false },
      consignorName: { type: DataTypes.STRING(100), allowNull: false },
      receivedDate: { type: DataTypes.DATEONLY, allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'open' },
      paidAmount: { type: DataTypes.INTEGER },
      // 'drawer' = cash from the open register, 'cash' = other cash, 'bank'
      paymentMethod: { type: DataTypes.STRING(10) },
      cashMovementId: { type: DataTypes.INTEGER },
      settledAt: { type: DataTypes.DATE },
      settledBy: { type: DataTypes.INTEGER },
      // The unsold goods of that consignment stayed here.
      carriedFromId: { type: DataTypes.INTEGER },
      notes: { type: DataTypes.STRING(500) },
      idempotencyKey: { type: DataTypes.STRING(100) },
      createdBy: { type: DataTypes.INTEGER }
    },
    { freezeTableName: true, tableName: 'consignment' }
  )

  Consignment.associate = (models) => {
    Consignment.hasMany(models.consignment_item, { foreignKey: 'consignmentId', as: 'items' })
    Consignment.belongsTo(models.location, { foreignKey: 'store', as: 'storeData' })
  }

  return attachStoreTenant(Consignment)
}
