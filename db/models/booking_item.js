'use strict'

// Price snapshot of one line of a booking.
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
    'booking_item',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      bookingId: { allowNull: false, type: DataTypes.INTEGER },
      packageId: { allowNull: true, type: DataTypes.INTEGER },
      name: { allowNull: false, type: DataTypes.STRING(150) },
      qty: { allowNull: false, type: DataTypes.INTEGER },
      unitPrice: money('unitPrice'),
      totalPrice: money('totalPrice')
    },
    {
      freezeTableName: true,
      tableName: 'booking_item'
    }
  )
}
