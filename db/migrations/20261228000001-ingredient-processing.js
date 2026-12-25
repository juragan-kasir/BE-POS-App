'use strict'

// Batch B45. Processing ingredients into another ingredient (10 kg of beef
// into 140 meatballs) with the quantities that really came out, plus the
// exact average cost of an ingredient.
//
// ingredient.costPrice is whole rupiah per purchase unit, so a meatball of
// Rp8.571,43 was kept as Rp8.571. exactBaseCost holds the same average per
// base unit with eight decimals; the code uses it only while it still agrees
// with costPrice (itemCostService), so a price typed by hand always wins.
//
// Additive and guarded (add-if-missing): replay-safe.

const HEADER = 'ingredient_processing'
const LINE = 'ingredient_processing_line'

module.exports = {
  async up(queryInterface, Sequelize) {
    const q = (sql) => queryInterface.sequelize.query(sql)
    const fk = (model, allowNull, onDelete) => ({
      allowNull,
      type: Sequelize.INTEGER,
      references: { model, key: 'id' },
      onUpdate: 'CASCADE',
      onDelete
    })
    const id = { allowNull: false, autoIncrement: true, primaryKey: true, type: Sequelize.INTEGER }
    const stamp = { allowNull: false, type: Sequelize.DATE, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') }
    const cost = { allowNull: false, type: Sequelize.DECIMAL(20, 8), defaultValue: 0 }

    const ingredient = await queryInterface.describeTable('ingredient')
    if (!ingredient.exactBaseCost) {
      await queryInterface.addColumn('ingredient', 'exactBaseCost', {
        type: Sequelize.DECIMAL(20, 8),
        allowNull: true
      })
    }

    const tables = await queryInterface.showAllTables()
    if (!tables.includes(HEADER)) {
      await queryInterface.createTable(HEADER, {
        id,
        tenantId: fk('tenant', false, 'RESTRICT'),
        store: fk('location', false, 'RESTRICT'),
        processNo: { allowNull: false, type: Sequelize.STRING(40) },
        processDate: { allowNull: false, type: Sequelize.DATEONLY },
        status: { allowNull: false, type: Sequelize.STRING(12), defaultValue: 'completed' },
        materialCost: cost,
        extraCost: { allowNull: false, type: Sequelize.BIGINT, defaultValue: 0 },
        extraCosts: { allowNull: false, type: Sequelize.JSONB, defaultValue: [] },
        notes: { type: Sequelize.STRING(500) },
        idempotencyKey: { type: Sequelize.STRING(100) },
        requestHash: { type: Sequelize.STRING(64) },
        cancelReason: { type: Sequelize.STRING(200) },
        cancelledAt: { type: Sequelize.DATE },
        cancelledBy: { type: Sequelize.INTEGER },
        createdBy: { type: Sequelize.INTEGER },
        createdAt: stamp,
        updatedAt: stamp
      })
      await q(`ALTER TABLE "${HEADER}" ADD CONSTRAINT "${HEADER}_values_check" CHECK (status IN ('completed','cancelled') AND "materialCost" >= 0 AND "extraCost" >= 0)`)
      await q(`CREATE UNIQUE INDEX "uq_${HEADER}_store_key" ON "${HEADER}" ("store", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL`)
      await q(`CREATE INDEX "${HEADER}_store_date_idx" ON "${HEADER}" ("store", "processDate")`)
    }
    if (!tables.includes(LINE)) {
      await queryInterface.createTable(LINE, {
        id,
        processingId: fk(HEADER, false, 'CASCADE'),
        kind: { allowNull: false, type: Sequelize.STRING(6) },
        isMain: { allowNull: false, type: Sequelize.BOOLEAN, defaultValue: false },
        ingredientId: fk('ingredient', false, 'RESTRICT'),
        ingredientName: { allowNull: false, type: Sequelize.STRING },
        qty: { allowNull: false, type: Sequelize.DECIMAL(10, 4) },
        rejectQty: { allowNull: false, type: Sequelize.DECIMAL(10, 4), defaultValue: 0 },
        weight: { allowNull: false, type: Sequelize.DECIMAL(10, 4), defaultValue: 1 },
        baseUnit: { allowNull: false, type: Sequelize.STRING(20) },
        purchaseUnit: { allowNull: false, type: Sequelize.STRING },
        conversionFactor: { allowNull: false, type: Sequelize.DECIMAL(14, 4), defaultValue: 1 },
        cost,
        unitCost: cost,
        costBefore: cost,
        costAfter: cost
      })
      await q(`ALTER TABLE "${LINE}" ADD CONSTRAINT "${LINE}_values_check" CHECK (kind IN ('input','output') AND qty > 0 AND "rejectQty" >= 0 AND weight > 0 AND cost >= 0)`)
      await q(`CREATE UNIQUE INDEX "uq_${LINE}_ingredient" ON "${LINE}" ("processingId", "ingredientId")`)
      await q(`CREATE INDEX "${LINE}_ingredient_idx" ON "${LINE}" ("ingredientId")`)
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable(LINE)
    await queryInterface.dropTable(HEADER)
    await queryInterface.removeColumn('ingredient', 'exactBaseCost')
  }
}
