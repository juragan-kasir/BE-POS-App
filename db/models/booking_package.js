'use strict'

// A package or rental rate in the catalog of a booking tenant.
// BIGINT arrives from pg as a string; rupiah amounts fit a JS number.
module.exports = (sequelize, DataTypes) => {
  const money = (field) => ({
    allowNull: false,
    type: DataTypes.BIGINT,
    defaultValue: 0,
    get() {
      return Number(this.getDataValue(field))
    }
  })
  return sequelize.define(
    'booking_package',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      name: { allowNull: false, type: DataTypes.STRING(80) },
      category: { allowNull: false, type: DataTypes.STRING(20) },
      pricingMode: { allowNull: false, type: DataTypes.STRING(10), defaultValue: 'fixed' },
      basePrice: money('basePrice'),
      depositType: { allowNull: false, type: DataTypes.STRING(10), defaultValue: 'percent' },
      depositValue: money('depositValue'),
      durationMin: { allowNull: false, type: DataTypes.INTEGER, defaultValue: 0 },
      active: { allowNull: false, type: DataTypes.BOOLEAN, defaultValue: true },
      description: { allowNull: true, type: DataTypes.STRING(500) },
      createdBy: { allowNull: true, type: DataTypes.INTEGER },
      modifiedBy: { allowNull: true, type: DataTypes.INTEGER }
    },
    {
      paranoid: true,
      freezeTableName: true,
      tableName: 'booking_package'
    }
  )
}
