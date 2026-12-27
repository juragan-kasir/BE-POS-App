'use strict'

// unitCost is what the owner of the goods gets per piece sold.
module.exports = (sequelize, DataTypes) => {
  const Item = sequelize.define(
    'consignment_item',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      consignmentId: { type: DataTypes.INTEGER, allowNull: false },
      productId: { type: DataTypes.INTEGER, allowNull: false },
      productName: { type: DataTypes.STRING, allowNull: false },
      qtyIn: { type: DataTypes.INTEGER, allowNull: false },
      unitCost: { type: DataTypes.INTEGER, allowNull: false },
      qtyLeft: { type: DataTypes.INTEGER },
      // Gone but not rung up: paid to the owner, a loss for the outlet.
      qtyMissing: { type: DataTypes.INTEGER }
    },
    { freezeTableName: true, tableName: 'consignment_item', timestamps: false }
  )

  Item.associate = (models) => {
    Item.belongsTo(models.consignment, { foreignKey: 'consignmentId', as: 'consignmentData' })
    Item.belongsTo(models.product, { foreignKey: 'productId', as: 'productData' })
  }

  return Item
}
