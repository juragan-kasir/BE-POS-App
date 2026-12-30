'use strict'
const { createAudit } = require('../../utils/auditLog')
const { answer } = require('../../utils/oneOutletHandler')
const fixedAssets = require('../service/fixedAssetService')
const loans = require('../service/loanService')
const wealth = require('../service/wealthService')

const handle = (handler) => answer('assets and debts', handler)

const saved = (res, { row, replayed }) =>
  res.status(replayed ? 200 : 201).json({ success: true, data: { id: row.id, status: row.status } })

const done = (res, row) => res.status(200).json({ success: true, data: { id: row.id, status: row.status } })

// BR-FIN-016, BR-FIN-019…021
module.exports = {
  overview: handle(async (req, res, store) => {
    res.status(200).json({ success: true, data: await wealth.overview(store) })
  }),

  createAsset: handle(async (req, res, store) => {
    const result = await fixedAssets.create({ store, body: req.body || {}, userId: req.user?.id })
    const { row, replayed } = result
    if (!replayed) createAudit(req, 'create', 'fixed_asset', row.id, `Recorded asset ${row.name} Rp ${Number(row.price)}`)
    saved(res, result)
  }),

  disposeAsset: handle(async (req, res, store) => {
    const row = await fixedAssets.dispose({ store, id: req.params.id, body: req.body || {}, userId: req.user?.id })
    createAudit(req, 'update', 'fixed_asset', row.id, `Asset ${row.name} left the outlet for Rp ${Number(row.proceeds)}`)
    done(res, row)
  }),

  cancelAsset: handle(async (req, res, store) => {
    const row = await fixedAssets.cancel({ store, id: req.params.id, userId: req.user?.id })
    createAudit(req, 'delete', 'fixed_asset', row.id, `Cancelled ${row.status === 'active' ? 'the sale of ' : ''}asset ${row.name}`)
    done(res, row)
  }),

  createLoan: handle(async (req, res, store) => {
    const result = await loans.create({ store, body: req.body || {}, userId: req.user?.id })
    const { row, replayed } = result
    if (!replayed) createAudit(req, 'create', 'loan', row.id, `Recorded loan from ${row.lender} Rp ${Number(row.amount)}`)
    saved(res, result)
  }),

  cancelLoan: handle(async (req, res, store) => {
    const row = await loans.cancel({ store, id: req.params.id, userId: req.user?.id })
    createAudit(req, 'delete', 'loan', row.id, `Cancelled loan from ${row.lender}`)
    done(res, row)
  }),

  payLoan: handle(async (req, res, store) => {
    const result = await loans.pay({ store, id: req.params.id, body: req.body || {}, userId: req.user?.id })
    const { row, replayed } = result
    if (!replayed) {
      createAudit(req, 'create', 'loan_payment', row.id, `Paid loan #${row.loanId}: principal ${Number(row.principal)}, interest ${Number(row.interest)}`)
    }
    saved(res, result)
  }),

  cancelLoanPayment: handle(async (req, res, store) => {
    const row = await loans.cancelPayment({ store, id: req.params.id, userId: req.user?.id })
    createAudit(req, 'delete', 'loan_payment', row.id, `Cancelled a payment of loan #${row.loanId}`)
    done(res, row)
  })
}
