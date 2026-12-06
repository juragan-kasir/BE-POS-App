'use strict'

// One reporting definition of a completed sale, shared by the register
// (X/Z, close, reconciliation) and the daily / profit-per-product reports.
//
// A sale counts once it was settled, even if it was later refunded by a
// sales return: its gross figures stay on the sale and the refund is
// reported separately, exactly like its +/- ledger rows.
//
// A partially refunded sale is a completed sale; a partially paid bill is
// not. New rows carry the precise enum value. Historical 'partial' rows can
// be either state, so 'partial' counts only when an approved sales return
// explains it.
//
// `q` qualifies the order columns: 'o.' for an aliased "order", '' when the
// query reads "order" unaliased (the EXISTS then needs the table name).

function approvedReturnExistsSql(q = '') {
  const orderId = q ? `${q}"id"` : '"order"."id"'
  return `EXISTS (SELECT 1 FROM "sales_return" sr
    WHERE sr."order" = ${orderId} AND sr."status" = 'approved' AND sr."deletedAt" IS NULL)`
}

function completedSaleSql(q = '') {
  return `(${q}"status" NOT IN ('cancelled', 'void')
    AND (${q}"paymentStatus" IN ('paid', 'refunded', 'partially_refunded')
      OR (${q}"paymentStatus" = 'partial' AND ${approvedReturnExistsSql(q)})))`
}

// Unsettled = not yet fully collected: 'unpaid', 'partially_paid', or a
// historical 'partial' that is an unfinished split bill rather than a
// partial refund.
function unsettledSaleSql(q = '') {
  return `(${q}"paymentStatus" = 'unpaid'
    OR ${q}"paymentStatus" = 'partially_paid'
    OR (${q}"paymentStatus" = 'partial' AND NOT ${approvedReturnExistsSql(q)}))`
}

// An order belongs to the shift whose register took its first payment,
// judged by when that payment happened (DR-23 §I: every record booked to
// the register counts, whoever created the order). Using the order's own
// createdAt dropped QR orders placed just before the drawer opened, while
// the cash ledger (payment time) still counted their money.
//
// Needs the replacements :registerId, :openedAt and :endAt. Always pass an
// alias ('o.'): unqualified, `id` would resolve to the subquery's own table.
function firstSettledInRegisterSql(q) {
  return `EXISTS (
    SELECT 1 FROM (
      SELECT t1."cashRegisterId" AS "registerId", t1."createdAt" AS "paidAt"
        FROM "transaction" t1
       WHERE t1."order" = ${q}id AND t1."amount" > 0
       ORDER BY t1."createdAt", t1.id
       LIMIT 1
    ) first_payment
    WHERE COALESCE(first_payment."registerId", ${q}"cashRegisterId") = :registerId
      AND first_payment."paidAt" >= :openedAt AND first_payment."paidAt" <= :endAt
  )`
}

module.exports = {
  completedSaleSql,
  unsettledSaleSql,
  approvedReturnExistsSql,
  firstSettledInRegisterSql
}
