'use strict'

// The cost of one sold unit is often far below a rupiah with two decimals
// can hold: a drink sold per ml costs Rp3,3333, and Rp3,33 × 10.000 ml is
// Rp33 short. Keep eight decimals; every existing value is unchanged.
//
// Batch B44. Replay-safe, and the code works before and after it.

const TABLE = 'order_item'
const COLUMN = 'hppSnapshot'

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `ALTER TABLE "${TABLE}" ALTER COLUMN "${COLUMN}" TYPE NUMERIC(20, 8)`
    )
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      `ALTER TABLE "${TABLE}" ALTER COLUMN "${COLUMN}" TYPE NUMERIC(15, 2)`
    )
  }
}
