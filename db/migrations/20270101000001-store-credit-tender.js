'use strict'

// Batch B49. The part of a Retail sale the customer still owes (kas bon,
// BR-CRD-002) is a ledger row of its own: STORE_CREDIT joins the tenders the
// CHECK of 20261013000005 accepts. Still NOT VALID, so no old row is read or
// changed. Replay-safe.

const CONSTRAINT = 'transaction_typepayment_canonical'
const TENDERS = ['CASH', 'CARD', 'BANK_TRANSFER', 'E_WALLET', 'QRIS', 'POINTS', 'OTHER']

const replaceCheck = (queryInterface, values) =>
  queryInterface.sequelize.query(
    `ALTER TABLE "transaction"
       DROP CONSTRAINT IF EXISTS "${CONSTRAINT}",
       ADD CONSTRAINT "${CONSTRAINT}"
       CHECK ("typePayment" IN (${values.map((v) => `'${v}'`).join(', ')})) NOT VALID`
  )

module.exports = {
  up: (queryInterface) => replaceCheck(queryInterface, [...TENDERS, 'STORE_CREDIT']),
  // Existing credit sales stay readable, but can no longer be updated.
  down: (queryInterface) => replaceCheck(queryInterface, TENDERS)
}
