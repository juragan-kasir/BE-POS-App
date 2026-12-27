'use strict'

const db = require('../../db/models')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { enqueueAccountingJob, attemptJob, recordImmediateAttempt } = require('./accountingOutboxService')
const { resolveProductUnitCosts } = require('./itemCostService')

// Books of a stock transfer. The value is fixed when the goods leave; the
// receipt and the cancellation use that same value, read back from the queued
// 'out' job, so both sides always match even when a cost changed meanwhile.

const JOB = { jobType: 'stock_transfer_journal', referenceType: 'stock_transfer' }

const enqueue = async (transfer, { direction, store, amount, userId, transaction }) =>
  enqueueAccountingJob({
    ...JOB,
    store,
    referenceId: transfer.id,
    payload: {
      store,
      transferId: transfer.id,
      transferNumber: transfer.transferNumber,
      direction,
      amount,
      date: getStoreLocalDate(await resolveStoreTimezone(store, { transaction })),
      createdBy: userId
    },
    transaction
  })

async function enqueueTransferSent({ transfer, userId, transaction }) {
  const lines = await db.stock_transfer_item.findAll({ where: { stockTransfer: transfer.id }, transaction })
  const costs = await resolveProductUnitCosts(
    lines.filter((l) => l.product).map((l) => l.product),
    transfer.fromStore,
    transaction
  )
  const value = lines.reduce(
    (sum, l) =>
      sum +
      (l.product
        ? Number(l.qty) * (costs.get(Number(l.product)) || 0)
        : Number(l.baseQty) * Number(l.unitCost || 0)),
    0
  )
  const amount = Math.round(value * 100) / 100
  if (!(amount > 0)) return null
  return enqueue(transfer, { direction: 'out', store: transfer.fromStore, amount, userId, transaction })
}

async function enqueueTransferEnded({ transfer, direction, userId, transaction }) {
  // Sent without a cost, or before transfers were booked: nothing to undo.
  const sent = await db.accounting_outbox.findOne({
    where: { ...JOB, referenceId: transfer.id, payload: { direction: 'out' } },
    transaction
  })
  if (!sent) return null
  const store = direction === 'in' ? transfer.toStore : transfer.fromStore
  return enqueue(transfer, { direction, store, amount: sent.payload.amount, userId, transaction })
}

// After the commit; a failure stays in the queue for the scheduler.
async function postTransferJournal(job) {
  if (!job) return
  const result = await attemptJob(job)
  await recordImmediateAttempt(job, result)
  if (!result.ok) console.error('Transfer journal deferred to retry queue:', result.error)
}

module.exports = { enqueueTransferSent, enqueueTransferEnded, postTransferJournal }
