'use strict'

// Batch B47. Goods left for sale by someone else (gorengan, crackers, side
// dishes): what came in at which price, what was left over, and what the
// owner of the goods was paid. New tables only; replay-safe.

const HEADER = 'consignment'
const ITEM = 'consignment_item'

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

    const tables = await queryInterface.showAllTables()
    if (!tables.includes(HEADER)) {
      await queryInterface.createTable(HEADER, {
        id,
        tenantId: fk('tenant', false, 'RESTRICT'),
        store: fk('location', false, 'RESTRICT'),
        consignNo: { allowNull: false, type: Sequelize.STRING(40) },
        consignorName: { allowNull: false, type: Sequelize.STRING(100) },
        receivedDate: { allowNull: false, type: Sequelize.DATEONLY },
        status: { allowNull: false, type: Sequelize.STRING(12), defaultValue: 'open' },
        paidAmount: { type: Sequelize.INTEGER },
        paymentMethod: { type: Sequelize.STRING(10) },
        cashMovementId: { type: Sequelize.INTEGER },
        settledAt: { type: Sequelize.DATE },
        settledBy: { type: Sequelize.INTEGER },
        carriedFromId: fk(HEADER, true, 'SET NULL'),
        notes: { type: Sequelize.STRING(500) },
        idempotencyKey: { type: Sequelize.STRING(100) },
        createdBy: { type: Sequelize.INTEGER },
        createdAt: stamp,
        updatedAt: stamp
      })
      await q(`ALTER TABLE "${HEADER}" ADD CONSTRAINT "${HEADER}_values_check" CHECK (status IN ('open','settled','cancelled') AND ("paidAmount" IS NULL OR "paidAmount" >= 0) AND ("paymentMethod" IS NULL OR "paymentMethod" IN ('drawer','cash','bank')))`)
      await q(`CREATE UNIQUE INDEX "uq_${HEADER}_store_key" ON "${HEADER}" ("store", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL`)
      await q(`CREATE INDEX "${HEADER}_store_status_idx" ON "${HEADER}" ("store", "status")`)
    }
    if (!tables.includes(ITEM)) {
      await queryInterface.createTable(ITEM, {
        id,
        consignmentId: fk(HEADER, false, 'CASCADE'),
        productId: fk('product', false, 'RESTRICT'),
        productName: { allowNull: false, type: Sequelize.STRING },
        qtyIn: { allowNull: false, type: Sequelize.INTEGER },
        unitCost: { allowNull: false, type: Sequelize.INTEGER },
        qtyLeft: { type: Sequelize.INTEGER },
        qtyMissing: { type: Sequelize.INTEGER }
      })
      await q(`ALTER TABLE "${ITEM}" ADD CONSTRAINT "${ITEM}_values_check" CHECK ("qtyIn" > 0 AND "unitCost" > 0 AND ("qtyLeft" IS NULL OR "qtyLeft" BETWEEN 0 AND "qtyIn") AND ("qtyMissing" IS NULL OR "qtyMissing" >= 0))`)
      await q(`CREATE UNIQUE INDEX "uq_${ITEM}_product" ON "${ITEM}" ("consignmentId", "productId")`)
      await q(`CREATE INDEX "${ITEM}_product_idx" ON "${ITEM}" ("productId")`)
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable(ITEM)
    await queryInterface.dropTable(HEADER)
  }
}
