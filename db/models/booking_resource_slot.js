'use strict'

// The time a booking occupies on a resource, buffers included. `blocking`
// follows the booking status; the DB refuses overlapping blocking slots.
module.exports = (sequelize, DataTypes) => {
  return sequelize.define(
    'booking_resource_slot',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      bookingId: { allowNull: false, type: DataTypes.INTEGER },
      resourceId: { allowNull: false, type: DataTypes.INTEGER },
      slotStart: { allowNull: false, type: DataTypes.DATE },
      slotEnd: { allowNull: false, type: DataTypes.DATE },
      blocking: { allowNull: false, type: DataTypes.BOOLEAN, defaultValue: false }
    },
    {
      freezeTableName: true,
      tableName: 'booking_resource_slot'
    }
  )
}
