const express = require('express')
const { menuWriteGate } = require('../../utils/menuWriteGate')
const router = express.Router()

// Role Management checkboxes guard the writes (api/menuRouteMap.js)
router.use(menuWriteGate('accounting.js'))
const accountingController = require('../controller/accounting')
const ownerMoney = require('../controller/ownerMoney')
const wealth = require('../controller/wealth')
const oneSaveAtATime = require('../../utils/oneSaveAtATime')
const authorization = require('../../utils/authorization')
const { requireRole } = require('../../utils/authorization')
const { validateStoreAccess } = require('../../utils/storeValidation')

router.get(
  '/accounts',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.listAccounts
)
router.post(
  '/accounts',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  oneSaveAtATime('account', (b) => b.code && `${b.store ?? ''}:${b.code}`),
  accountingController.createAccount
)
router.put(
  '/accounts/:id',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.updateAccount
)
router.delete(
  '/accounts/:id',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.deleteAccount
)

router.get(
  '/journals',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.listJournals
)
router.post(
  '/journals',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.createManualJournal
)
router.delete(
  '/journals/:id',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.deleteJournal
)

router.get(
  '/opening-balance',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.getOpeningBalance
)
router.post(
  '/opening-balance',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.createOpeningBalance
)
router.delete(
  '/opening-balance',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.cancelOpeningBalance
)

router.get(
  '/owner-money',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  ownerMoney.list
)
router.post(
  '/owner-money',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  ownerMoney.create
)
router.delete(
  '/owner-money/:id',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  ownerMoney.cancel
)

router.get(
  '/overview',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.getOverview
)

router.get(
  '/trial-balance',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.getTrialBalance
)
router.get(
  '/income-statement',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.getIncomeStatement
)
router.get(
  '/balance-sheet',
  authorization,
  requireRole('super_admin', 'admin'),
  validateStoreAccess,
  accountingController.getBalanceSheet
)

// BR-FIN-016, BR-FIN-019…021: fixed assets, loans, and what the outlet is worth
const owner = [authorization, requireRole('super_admin', 'admin'), validateStoreAccess]
router.get('/wealth', ...owner, wealth.overview)
router.post('/assets', ...owner, wealth.createAsset)
router.post('/assets/:id/dispose', ...owner, wealth.disposeAsset)
router.delete('/assets/:id', ...owner, wealth.cancelAsset)
router.post('/loans', ...owner, wealth.createLoan)
router.delete('/loans/:id', ...owner, wealth.cancelLoan)
router.post('/loans/:id/payments', ...owner, wealth.payLoan)
router.delete('/loan-payments/:id', ...owner, wealth.cancelLoanPayment)

module.exports = router
