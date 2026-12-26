'use strict'
const db = require('../db/models')

// Ingredient stock is kept in the base unit (gram), bought in another (kg):
// every quantity in stock_history and on the stock screens is a base quantity.
const stockUnitOf = (ingredient) => ingredient?.baseUnit || ingredient?.unit || 'pcs'

// Receipts used to store the buying unit next to a base quantity, so a purchase
// of 3 kg read "+3.000 kg". Label ingredient rows with the unit they are in.
async function labelIngredientUnits(rows) {
  const ids = [...new Set(rows.map((r) => r.ingredient).filter(Boolean))]
  if (ids.length === 0) return rows
  const ingredients = await db.ingredient.findAll({
    where: { id: ids },
    attributes: ['id', 'unit', 'baseUnit'],
    paranoid: false,
    raw: true
  })
  const units = new Map(ingredients.map((i) => [Number(i.id), stockUnitOf(i)]))
  for (const row of rows) {
    const unit = units.get(Number(row.ingredient))
    if (unit) row.unit = unit
  }
  return rows
}

// A purchase line that brings a low ingredient back to its minimum. Stock and
// minimum are in the base unit, the price is per buying unit: 5.000 gram short
// is 5 kg, not 5.000 kg.
function restockLine(ingredient) {
  const conversionToBase = Number(ingredient.conversionFactor) || 1
  const shortage = Number(ingredient.minStock || 0) - Number(ingredient.stock || 0)
  return {
    ingredient: ingredient.id,
    ingredientName: ingredient.name,
    quantity: shortage > 0 ? Math.ceil((shortage / conversionToBase) * 100) / 100 : 1,
    price: ingredient.costPrice || 0,
    unit: ingredient.unit || 'pcs',
    conversionToBase
  }
}

module.exports = { stockUnitOf, labelIngredientUnits, restockLine }
