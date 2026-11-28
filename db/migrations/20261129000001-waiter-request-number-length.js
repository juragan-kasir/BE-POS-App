'use strict'

// Batch B29: waiter_request.requestNumber VARCHAR(20) -> VARCHAR(40).
//
// utils/documentNumber.js formats every document number as
// `<PREFIX>-<storeId>-<yymmdd>-<seq 4+ digits>`. For waiter requests that is
// 15 characters plus the store id, so an outlet id of 6+ digits overflowed
// the column and POST /waiter-request/customer-create answered
// 400 VALUE_TOO_LONG. The longest possible value (INTEGER store id, 6-digit
// daily sequence) is 27 characters. Every other document number column is
// already VARCHAR(255).
//
// Safety, like 20261024000001-dr28-widen-text-columns.js: widening a VARCHAR
// is catalog-only in Postgres (no table rewrite). The column is only ever
// widened (already wider, TEXT or missing = no-op), so the migration replays
// safely. down() is a no-op: narrowing could refuse rows written after it.

const TABLE = 'waiter_request'
const COLUMN = 'requestNumber'
const LENGTH = 40

/** True when the current column must be widened. */
const needsWidening = (col) => !!col && col.dataType === 'character varying' && Number(col.length) < LENGTH

async function currentColumn(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(
    `SELECT data_type, character_maximum_length
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = :table AND column_name = :column`,
    { replacements: { table: TABLE, column: COLUMN }, transaction }
  )
  return rows[0] ? { dataType: rows[0].data_type, length: rows[0].character_maximum_length } : null
}

module.exports = {
  TABLE,
  COLUMN,
  LENGTH,
  needsWidening,
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      // Never queue behind a long-running lock on a busy table.
      await queryInterface.sequelize.query("SET LOCAL lock_timeout = '5s'", { transaction })
      if (!needsWidening(await currentColumn(queryInterface, transaction))) return
      await queryInterface.sequelize.query(
        `ALTER TABLE "${TABLE}" ALTER COLUMN "${COLUMN}" TYPE VARCHAR(${LENGTH})`,
        { transaction }
      )
    })
  },
  async down() {
    // Intentionally a no-op: see the header.
  }
}
