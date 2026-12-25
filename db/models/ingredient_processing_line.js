'use strict'

// qty is in the ingredient's base unit; purchaseUnit and conversionFactor are
// kept as they were, so "10 kg" still reads 10 kg after the item is edited.
module.exports = (sequelize, DataTypes) => {
  const number = (name, type, defaultValue = 0) => ({
    type,
    allowNull: false,
    defaultValue,
    get() {
      return Number(this.getDataValue(name))
    }
  })
  const Line = sequelize.define(
    'ingredient_processing_line',
    {
      id: { allowNull: false, autoIncrement: true, primaryKey: true, type: DataTypes.INTEGER },
      processingId: { type: DataTypes.INTEGER, allowNull: false },
      kind: { type: DataTypes.STRING(6), allowNull: false },
      // The input the yield is measured against (the beef).
      isMain: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      ingredientId: { type: DataTypes.INTEGER, allowNull: false },
      ingredientName: { type: DataTypes.STRING, allowNull: false },
      qty: number('qty', DataTypes.DECIMAL(10, 4)),
      // Pieces that failed: not in stock, their cost is carried by the good ones.
      rejectQty: number('rejectQty', DataTypes.DECIMAL(10, 4)),
      // Size of one piece relative to the other outputs; splits the cost.
      weight: number('weight', DataTypes.DECIMAL(10, 4), 1),
      baseUnit: { type: DataTypes.STRING(20), allowNull: false },
      purchaseUnit: { type: DataTypes.STRING, allowNull: false },
      conversionFactor: number('conversionFactor', DataTypes.DECIMAL(14, 4), 1),
      cost: number('cost', DataTypes.DECIMAL(20, 8)),
      unitCost: number('unitCost', DataTypes.DECIMAL(20, 8)),
      // Average cost per base unit around this run (0 = unknown).
      costBefore: number('costBefore', DataTypes.DECIMAL(20, 8)),
      costAfter: number('costAfter', DataTypes.DECIMAL(20, 8))
    },
    { freezeTableName: true, tableName: 'ingredient_processing_line', timestamps: false }
  )

  Line.associate = (models) => {
    Line.belongsTo(models.ingredient_processing, { foreignKey: 'processingId', as: 'processing' })
    Line.belongsTo(models.ingredient, { foreignKey: 'ingredientId', as: 'ingredientData' })
  }

  return Line
}
