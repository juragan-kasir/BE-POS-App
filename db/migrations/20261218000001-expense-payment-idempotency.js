'use strict'

// RV6-7 / BA-05: payment retry idempotency for expense markPaid.
//
// A client may retry PUT /expense/mark-paid/:id with the same Idempotency-Key
// after a lost response. The contiguous unique index on (expenseId,
// idempotencyKey) lets one request create a payment and makes the retry a
// replay; nullable so legacy and unkeyed payments keep their old behaviour.

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('expense_payment')
    if (!table.idempotencyKey) {
      await queryInterface.addColumn('expense_payment', 'idempotencyKey', {
        type: Sequelize.STRING,
        allowNull: true
      })
    }
    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS expense_payment_expense_idempotency_unique
      ON "expense_payment" ("expenseId", "idempotencyKey")
      WHERE "idempotencyKey" IS NOT NULL
    `)
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      'DROP INDEX IF EXISTS expense_payment_expense_idempotency_unique'
    )
    const table = await queryInterface.describeTable('expense_payment')
    if (table.idempotencyKey) {
      await queryInterface.removeColumn('expense_payment', 'idempotencyKey')
    }
  }
}
