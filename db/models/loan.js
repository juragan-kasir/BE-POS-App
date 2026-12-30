'use strict'
const { attachStoreTenant } = require('../../utils/storeTenant')

// Money the outlet borrowed (api/service/loanService).
module.exports = (sequelize, DataTypes) => {
  const model = sequelize.define(
    'loan',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { type: DataTypes.INTEGER, allowNull: false },
      date: { type: DataTypes.DATEONLY, allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'active' },
      notes: { type: DataTypes.STRING(500) },
      idempotencyKey: { type: DataTypes.STRING(255), allowNull: false },
      createdBy: { type: DataTypes.INTEGER },
      lender: { type: DataTypes.STRING(100), allowNull: false },
      amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
      // 'cash' | 'bank' | 'before' (owed already, no money came in now)
      receivedTo: { type: DataTypes.STRING(10), allowNull: false },
      dueDate: { type: DataTypes.DATEONLY }
    },
    { freezeTableName: true, tableName: 'loan' }
  )

  model.associate = (models) => {
    model.hasMany(models.loan_payment, { foreignKey: 'loanId', as: 'payments' })
  }

  return attachStoreTenant(model)
}
