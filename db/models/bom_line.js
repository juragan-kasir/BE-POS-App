'use strict'
module.exports = (sequelize, DataTypes) => {
  const bom_line = sequelize.define(
    'bom_line',
    {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: DataTypes.INTEGER
      },
      bomHeaderId: {
        allowNull: false,
        type: DataTypes.INTEGER
      },
      ingredientId: {
        allowNull: false,
        type: DataTypes.INTEGER
      },
      // G-12: fractional recipe quantities (0.5 g, 1.25 ml). DECIMAL keeps
      // exact precision; the getter keeps the JSON value a number so existing
      // FE consumers and tests see 1.25, not the driver's "1.2500" string.
      qty: {
        type: DataTypes.DECIMAL(10, 4),
        defaultValue: 0,
        get() {
          const value = this.getDataValue('qty')
          return value == null ? value : Number(value)
        }
      },
      unit: {
        type: DataTypes.STRING,
        defaultValue: 'pcs'
      },
      notes: {
        type: DataTypes.TEXT
      }
    },
    {
      paranoid: true,
      freezeTableName: true,
      modelName: 'bom_line',
      tableName: 'bom_line'
    }
  )

  bom_line.associate = (models) => {
    bom_line.belongsTo(models.bom_header, {
      foreignKey: 'bomHeaderId',
      as: 'header'
    })
    bom_line.belongsTo(models.ingredient, {
      foreignKey: 'ingredientId',
      as: 'ingredientData'
    })
  }

  return bom_line
}
