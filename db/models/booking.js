'use strict'

// One booking (BOOKING-BA §5–6). paidAmount = deposits + balances − refunds,
// kept by the payment handler under a row lock (BR-BKG-009).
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
  const Model = sequelize.define(
    'booking',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { allowNull: false, type: DataTypes.INTEGER },
      code: { allowNull: false, type: DataTypes.STRING(30) },
      source: { allowNull: false, type: DataTypes.STRING(10), defaultValue: 'admin' },
      status: { allowNull: false, type: DataTypes.STRING(20) },
      memberId: { allowNull: true, type: DataTypes.INTEGER },
      customerName: { allowNull: false, type: DataTypes.STRING(80) },
      customerPhone: { allowNull: false, type: DataTypes.STRING(20) },
      customerAddress: { allowNull: true, type: DataTypes.STRING(255) },
      startAt: { allowNull: false, type: DataTypes.DATE },
      endAt: { allowNull: false, type: DataTypes.DATE },
      holdUntil: { allowNull: true, type: DataTypes.DATE },
      notes: { allowNull: true, type: DataTypes.STRING(500) },
      subtotal: money('subtotal'),
      discount: money('discount'),
      total: money('total'),
      depositAmount: money('depositAmount'),
      paidAmount: money('paidAmount'),
      cancelReason: { allowNull: true, type: DataTypes.STRING(200) },
      cancelActor: { allowNull: true, type: DataTypes.STRING(10) },
      idempotencyKey: { allowNull: true, type: DataTypes.STRING(100) },
      requestHash: { allowNull: true, type: DataTypes.STRING(64) },
      createdBy: { allowNull: true, type: DataTypes.INTEGER },
      modifiedBy: { allowNull: true, type: DataTypes.INTEGER }
    },
    {
      paranoid: true,
      freezeTableName: true,
      tableName: 'booking'
    }
  )

  Model.associate = (models) => {
    Model.hasMany(models.booking_item, { foreignKey: 'bookingId', as: 'items' })
    Model.hasMany(models.booking_resource_slot, { foreignKey: 'bookingId', as: 'slots' })
  }

  return Model
}
