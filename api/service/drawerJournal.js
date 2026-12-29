'use strict'
const { attemptJob, enqueueAccountingJob, recordImmediateAttempt } = require('./accountingOutboxService')

// BR-FIN-017: queued when the difference is accepted — by itself at the close
// when it is small, or by the owner. A pending or rejected one is not booked.
const enqueueVarianceJournal = (register, userId, transaction) =>
  Number(register.variance)
    ? enqueueAccountingJob({
      jobType: 'cash_variance_journal',
      store: register.store,
      referenceType: 'cash_register',
      referenceId: register.id,
      payload: { registerId: register.id, createdBy: userId || null },
      transaction
    })
    : null

// After the commit. The movement or close is already saved, so a failure here is left
// to the outbox retry and never fails the request.
const postDrawerJournal = async (job) => {
  if (!job) return
  try {
    const result = await attemptJob(job)
    await recordImmediateAttempt(job, result)
    if (!result.ok) console.error('Cash drawer journal deferred to retry queue:', result.error)
  } catch (error) {
    console.error('Cash drawer journal deferred to retry queue:', error.message)
  }
}

module.exports = { enqueueVarianceJournal, postDrawerJournal }
