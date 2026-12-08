'use strict'

module.exports = {
  up: async (queryInterface) => {
    // G-10 (gap register 2026-12-05, migration contract MC-1; DR-23 §C/§E).
    // A retired split keeps a durable terminal status instead of a soft
    // delete, so the reason survives on the row and not only in the audit
    // log: a full/remainder settlement SUPERSEDES the remaining pending
    // plans, and an order void/cancel retires them as VOIDED/CANCELLED.
    // Additive enum growth only; existing 'pending'/'paid' rows are untouched.
    for (const value of ['cancelled', 'superseded', 'voided']) {
      await queryInterface.sequelize.query(
        `ALTER TYPE "enum_split_bill_status" ADD VALUE IF NOT EXISTS '${value}'`
      )
    }
  },

  down: async () => {
    // PostgreSQL cannot remove enum values without recreating the type and
    // every column that uses it. Retired split rows remain readable.
  }
}
