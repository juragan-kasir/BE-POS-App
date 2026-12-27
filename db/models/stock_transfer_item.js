'use strict'
module.exports = (sequelize, DataTypes) => {
  const stock_transfer_item = sequelize.define(
    'stock_transfer_item',
    {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: DataTypes.INTEGER
      },
      stockTransfer: {
        allowNull: false,
        type: DataTypes.INTEGER
      },
      // Exactly one of product / ingredient (batch B48).
      product: {
        type: DataTypes.INTEGER
      },
      ingredient: {
        type: DataTypes.INTEGER
      },
      // The branch's own ingredient row, known once it is received.
      toIngredient: {
        type: DataTypes.INTEGER
      },
      ingredientName: {
        type: DataTypes.STRING
      },
      baseQty: {
        type: DataTypes.DECIMAL(10, 4)
      },
      baseUnit: {
        type: DataTypes.STRING(20)
      },
      unitCost: {
        type: DataTypes.DECIMAL(20, 8)
      },
      qty: {
        allowNull: false,
        type: DataTypes.DECIMAL(10, 4)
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
      modelName: 'stock_transfer_item',
      tableName: 'stock_transfer_item'
    }
  )

  stock_transfer_item.associate = (models) => {
    stock_transfer_item.belongsTo(models.stock_transfer, {
      foreignKey: 'stockTransfer',
      as: 'transfer'
    })
    stock_transfer_item.belongsTo(models.product, {
      foreignKey: 'product',
      as: 'productData'
    })
  }

  return stock_transfer_item
}
