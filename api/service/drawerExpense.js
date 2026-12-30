'use strict'

const db = require('../../db/models')

// Which expenses leave the cash drawer (BR-CASH-004), shared by the POS cash
// register and the salon shift so the two can never disagree.

// BA-02 (BR-LDY-024): a laundry pays an expense out of the drawer when it is
// paid; expense.markPaid then books it as a cash_movement (petty_cash) on the
// open register, which the movement totals below already subtract. The
// F&B rule (BR-CASH-004: approved cash expenses CREATED during the session)
// must therefore skip laundry outlets and any expense paid from a drawer, or
// the same money would count twice (or count while still unpaid).
const CASH_EXPENSE_RULE_EXCLUSIONS = `
        AND NOT EXISTS (SELECT 1 FROM location l JOIN tenant tn ON tn.id = l."tenantId"
                         WHERE l.id = expense."store" AND tn."businessType" = 'laundry')
        AND NOT EXISTS (SELECT 1 FROM expense_payment ep
                          JOIN cash_movement cm ON cm."idempotencyKey" = 'expense-payment:' || ep.id
                         WHERE ep."expenseId" = expense.id)`

// A deleted expense was never paid out of this drawer. One deleted after the
// shift closed still counts there, so a closed shift keeps its figures.
const notDeletedByEndSql = (prefix = '') =>
  `(${prefix}"deletedAt" IS NULL OR ${prefix}"deletedAt" > :endAt)`

/**
 * Cash expenses per drawer: approved, paid in cash, created while that drawer
 * was open at its outlet. The end bound is the wall clock, not now(), which
 * stays at the start of the transaction and would miss a just-saved expense.
 */
const cashExpensesByRegister = async (registerIds, transaction) => {
  if (!registerIds.length) return new Map()
  const rows = await db.sequelize.query(
    `SELECT r.id, COALESCE(SUM(expense.amount), 0)::bigint AS total
       FROM cash_register r
       JOIN expense ON expense."store" = r."store"
      WHERE r.id IN (:registerIds)
        AND expense."paymentMethod" = 'cash'
        AND expense."status" = 'approved'
        AND expense."createdAt" BETWEEN COALESCE(r."openedAt", r."createdAt") AND COALESCE(r."closedAt", clock_timestamp())
        AND (expense."deletedAt" IS NULL OR expense."deletedAt" > COALESCE(r."closedAt", clock_timestamp()))${CASH_EXPENSE_RULE_EXCLUSIONS}
      GROUP BY r.id`,
    { replacements: { registerIds }, type: db.sequelize.QueryTypes.SELECT, transaction }
  )
  return new Map(rows.map((r) => [Number(r.id), Number(r.total)]))
}

// Reversing marks the original 'reversed' (so it leaves the totals) and writes
// an opposite row for the history and the books. Counting that row as well
// would take the money out of the drawer twice.
const COUNTED_MOVEMENT = '"reversalOfId" IS NULL'

/** Net of the drawer movements per drawer: put in minus taken out (BR-FIN-018). */
const cashMovementsByRegister = async (registerIds, transaction) => {
  if (!registerIds.length) return new Map()
  const rows = await db.sequelize.query(
    `SELECT "cashRegisterId" AS id, SUM(CASE WHEN type = 'cash_in' THEN amount ELSE -amount END)::bigint AS net
       FROM cash_movement
      WHERE "cashRegisterId" IN (:registerIds) AND status = 'active' AND ${COUNTED_MOVEMENT}
      GROUP BY "cashRegisterId"`,
    { replacements: { registerIds }, type: db.sequelize.QueryTypes.SELECT, transaction }
  )
  return new Map(rows.map((r) => [Number(r.id), Number(r.net)]))
}

module.exports = { CASH_EXPENSE_RULE_EXCLUSIONS, COUNTED_MOVEMENT, notDeletedByEndSql, cashExpensesByRegister, cashMovementsByRegister }
