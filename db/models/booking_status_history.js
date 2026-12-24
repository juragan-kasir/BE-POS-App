'use strict'

// Append-only trail of a booking (BR-BKG-018).
module.exports = (sequelize, DataTypes) => {
  return sequelize.define(
    'booking_status_history',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      bookingId: { allowNull: false, type: DataTypes.INTEGER },
      event: { allowNull: false, type: DataTypes.STRING(20) },
      fromStatus: { allowNull: true, type: DataTypes.STRING(20) },
      toStatus: { allowNull: false, type: DataTypes.STRING(20) },
      reason: { allowNull: true, type: DataTypes.STRING(200) },
      meta: { allowNull: true, type: DataTypes.JSONB },
      actorUserId: { allowNull: true, type: DataTypes.INTEGER }
    },
    {
      updatedAt: false,
      freezeTableName: true,
      tableName: 'booking_status_history'
    }
  )
}
