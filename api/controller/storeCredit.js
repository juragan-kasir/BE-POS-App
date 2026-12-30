'use strict'
const { createAudit } = require('../../utils/auditLog')
const { attemptJob, recordImmediateAttempt } = require('../service/accountingOutboxService')
const service = require('../service/storeCreditService')

const storeOf = (req) => {
  const store = Number(req.storeId)
  const several = Array.isArray(req.storeIds) && req.storeIds.length > 1
  if (!several && Number.isInteger(store) && store > 0) return store
  throw Object.assign(new Error('Choose one outlet'), { statusCode: 400, code: 'STORE_REQUIRED' })
}

const answer = (handler) => async (req, res) => {
  try {
    await handler(req, res, storeOf(req))
  } catch (error) {
    if (error.statusCode) {
      return res
        .status(error.statusCode)
        .json({ success: false, code: error.code, message: error.message, ...(error.extra || {}) })
    }
    console.error('store credit error:', error)
    return res.status(500).json({ success: false, message: 'Internal server error' })
  }
}

// The money is saved: a journal that fails here is retried from the outbox.
const postJournal = async (job) => {
  if (!job) return
  try {
    const result = await attemptJob(job)
    await recordImmediateAttempt(job, result)
    if (!result.ok) console.error('Store credit journal deferred to retry queue:', result.error)
  } catch (error) {
    console.error('Store credit journal deferred to retry queue:', error.message)
  }
}

module.exports = {
  list: answer(async (req, res, store) => {
    res.status(200).json({ success: true, data: await service.listMembers(store) })
  }),

  detail: answer(async (req, res, store) => {
    res.status(200).json({ success: true, data: await service.memberDetail({ store, memberId: req.params.id }) })
  }),

  pay: answer(async (req, res, store) => {
    const { receipt, replayed, journalJob } = await service.pay({
      store,
      memberId: req.params.id,
      body: req.body || {},
      user: req.user
    })
    await postJournal(journalJob)
    if (!replayed) {
      createAudit(req, 'create', 'ar_payment', receipt.id, `Kas bon ${receipt.member.name} dibayar Rp ${receipt.amount} (${receipt.receiptNo})`)
    }
    res.status(replayed ? 200 : 201).json({ success: true, data: receipt })
  }),

  writeOff: answer(async (req, res, store) => {
    const { debt, amount, reason, journalJob } = await service.writeOff({
      store,
      id: req.params.id,
      reason: req.body?.reason,
      user: req.user
    })
    await postJournal(journalJob)
    createAudit(req, 'delete', 'accounts_receivable', debt.id, `Kas bon ${debt.invoiceNo} Rp ${amount} dihapus sebagai piutang macet: ${reason}`)
    res.status(200).json({ success: true, data: { id: debt.id, amount, status: debt.status } })
  })
}
