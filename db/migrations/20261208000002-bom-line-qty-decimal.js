'use strict'

// G-12 (audit P-2, BRD HPP): recipe quantities must allow fractions (0.5 g of
// spice, 1.25 ml of sauce, half an egg). bom_line.qty was INTEGER, so a
// fractional recipe line silently truncated and HPP drifted. Widen to the
// 4-decimal convention used by every other quantity column (stock,
// goods_receipt_item, purchase_order_item). Widening is a no-op once numeric.
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('bom_line')
    if (!table.qty) return
    const type = String(table.qty.type || '').toUpperCase()
    if (type.includes('DECIMAL') || type.includes('NUMERIC')) return
    await queryInterface.changeColumn('bom_line', 'qty', {
      type: Sequelize.DECIMAL(10, 4),
      allowNull: table.qty.allowNull,
      defaultValue: 0
    })
  },

  async down(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('bom_line')
    if (!table.qty) return
    const type = String(table.qty.type || '').toUpperCase()
    if (!(type.includes('DECIMAL') || type.includes('NUMERIC'))) return
    // Guarded rollback: only if no fractional value would be lost.
    const [row] = await queryInterface.sequelize.query(
      `SELECT 1 FROM "bom_line" WHERE "qty" IS NOT NULL AND ("qty"::numeric % 1) <> 0 LIMIT 1`,
      { type: queryInterface.sequelize.QueryTypes.SELECT }
    )
    if (row) {
      throw new Error('Cannot downgrade bom_line.qty: fractional recipe quantities would be lost')
    }
    await queryInterface.changeColumn('bom_line', 'qty', {
      type: Sequelize.INTEGER,
      allowNull: table.qty.allowNull,
      defaultValue: 0
    })
  }
}
