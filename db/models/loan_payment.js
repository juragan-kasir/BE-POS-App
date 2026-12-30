'use strict'
const { attachStoreTenant } = require('../../utils/storeTenant')

// One instalment of a loan: principal and interest apart.
module.exports = (sequelize, DataTypes) => {
  const model = sequelize.define(
    'loan_payment',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { type: DataTypes.INTEGER, allowNull: false },
      date: { type: DataTypes.DATEONLY, allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'active' },
      notes: { type: DataTypes.STRING(500) },
      idempotencyKey: { type: DataTypes.STRING(255), allowNull: false },
      createdBy: { type: DataTypes.INTEGER },
      loanId: { type: DataTypes.INTEGER, allowNull: false },
      principal: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
      interest: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
      paidFrom: { type: DataTypes.STRING(10), allowNull: false }
    },
    { freezeTableName: true, tableName: 'loan_payment' }
  )

  model.associate = (models) => {
    model.belongsTo(models.loan, { foreignKey: 'loanId', as: 'loanData' })
  }

  return attachStoreTenant(model)
}
