'use strict'

// Weekly opening windows of a resource, in the outlet's own time zone.
module.exports = (sequelize, DataTypes) => {
  return sequelize.define(
    'booking_resource_availability',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      resourceId: { allowNull: false, type: DataTypes.INTEGER },
      dayOfWeek: { allowNull: false, type: DataTypes.SMALLINT },
      startTime: { allowNull: false, type: DataTypes.TIME },
      endTime: { allowNull: false, type: DataTypes.TIME },
      available: { allowNull: false, type: DataTypes.BOOLEAN, defaultValue: true }
    },
    {
      freezeTableName: true,
      tableName: 'booking_resource_availability'
    }
  )
}
