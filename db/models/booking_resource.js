'use strict'

// A person, unit or venue that can be booked once at a time (OQ-BKG-03: three
// identical cars are three resources). userId links a `person` to a staff login.
module.exports = (sequelize, DataTypes) => {
  const Model = sequelize.define(
    'booking_resource',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      tenantId: { allowNull: false, type: DataTypes.INTEGER, references: { model: 'tenant', key: 'id' } },
      store: { allowNull: false, type: DataTypes.INTEGER },
      type: { allowNull: false, type: DataTypes.STRING(10) },
      name: { allowNull: false, type: DataTypes.STRING(80) },
      code: { allowNull: true, type: DataTypes.STRING(20) },
      color: { allowNull: false, type: DataTypes.STRING(7), defaultValue: '#059669' },
      active: { allowNull: false, type: DataTypes.BOOLEAN, defaultValue: true },
      bufferBeforeMin: { allowNull: false, type: DataTypes.INTEGER, defaultValue: 0 },
      bufferAfterMin: { allowNull: false, type: DataTypes.INTEGER, defaultValue: 0 },
      userId: { allowNull: true, type: DataTypes.INTEGER },
      createdBy: { allowNull: true, type: DataTypes.INTEGER },
      modifiedBy: { allowNull: true, type: DataTypes.INTEGER }
    },
    {
      paranoid: true,
      freezeTableName: true,
      tableName: 'booking_resource'
    }
  )

  Model.associate = (models) => {
    Model.hasMany(models.booking_resource_availability, { foreignKey: 'resourceId', as: 'availability' })
  }

  return Model
}
