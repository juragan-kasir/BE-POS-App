'use strict'

// Money received for or returned from a booking.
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
    'booking_payment',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      bookingId: { allowNull: false, type: DataTypes.INTEGER },
      kind: { allowNull: false, type: DataTypes.STRING(10) },
      method: { allowNull: false, type: DataTypes.STRING(10) },
      amount: money('amount'),
      status: { allowNull: false, type: DataTypes.STRING(10), defaultValue: 'paid' },
      reference: { allowNull: true, type: DataTypes.STRING(60) },
      note: { allowNull: true, type: DataTypes.STRING(200) },
      paidAt: { allowNull: true, type: DataTypes.DATE },
      actorUserId: { allowNull: true, type: DataTypes.INTEGER },
      idempotencyKey: { allowNull: true, type: DataTypes.STRING(100) },
      requestHash: { allowNull: true, type: DataTypes.STRING(64) }
    },
    {
      freezeTableName: true,
      tableName: 'booking_payment'
    }
  )
}
