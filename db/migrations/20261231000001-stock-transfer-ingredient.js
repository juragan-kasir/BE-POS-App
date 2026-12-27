'use strict'

// Batch B48. A stock transfer line carries a product OR an ingredient: the
// central kitchen sends broth, meatballs or raw beef to a branch. Additive;
// existing lines keep their product. Replay-safe.

const TABLE = 'stock_transfer_item'
const CHECK = 'stock_transfer_item_subject_check'

module.exports = {
  async up(queryInterface, Sequelize) {
    const q = (sql) => queryInterface.sequelize.query(sql)
    const columns = await queryInterface.describeTable(TABLE)
    const add = async (name, spec) => {
      if (!columns[name]) await queryInterface.addColumn(TABLE, name, spec)
    }
    const ingredientFk = {
      allowNull: true,
      type: Sequelize.INTEGER,
      references: { model: 'ingredient', key: 'id' },
      onUpdate: 'CASCADE',
      onDelete: 'RESTRICT'
    }
    await add('ingredient', ingredientFk)
    await add('toIngredient', ingredientFk)
    await add('ingredientName', { type: Sequelize.STRING })
    // `qty`/`unit` keep what was typed (2 kg); baseQty is what moves (2000 gram).
    await add('baseQty', { type: Sequelize.DECIMAL(10, 4) })
    await add('baseUnit', { type: Sequelize.STRING(20) })
    // Cost of one base unit at the sender when it left.
    await add('unitCost', { type: Sequelize.DECIMAL(20, 8) })
    await q(`ALTER TABLE "${TABLE}" ALTER COLUMN "product" DROP NOT NULL`)
    await q(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${CHECK}"`)
    await q(`ALTER TABLE "${TABLE}" ADD CONSTRAINT "${CHECK}" CHECK (("product" IS NULL) <> ("ingredient" IS NULL) AND ("ingredient" IS NULL OR "baseQty" > 0))`)
    await q(`CREATE INDEX IF NOT EXISTS "${TABLE}_ingredient_idx" ON "${TABLE}" ("ingredient") WHERE "ingredient" IS NOT NULL`)
  },

  // Refuses (NOT NULL) while ingredient lines exist: they have no product.
  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql)
    await q(`ALTER TABLE "${TABLE}" ALTER COLUMN "product" SET NOT NULL`)
    await q(`ALTER TABLE "${TABLE}" DROP CONSTRAINT IF EXISTS "${CHECK}"`)
    for (const name of ['unitCost', 'baseUnit', 'baseQty', 'ingredientName', 'toIngredient', 'ingredient']) {
      await queryInterface.removeColumn(TABLE, name)
    }
  }
}
