const express = require('express')
const router = express.Router()
const storeCredit = require('../controller/storeCredit')
const authorization = require('../../utils/authorization')
const { requireRole } = require('../../utils/authorization')
const { validateStoreAccess } = require('../../utils/storeValidation')

// BR-CRD-001…005: the cashier sees who owes and takes instalments; only the
// owner writes a debt off.
const staff = requireRole('super_admin', 'admin', 'kasir', 'user')

router.get('/members', authorization, staff, validateStoreAccess, storeCredit.list)
router.get('/member/:id', authorization, staff, validateStoreAccess, storeCredit.detail)
router.post('/member/:id/pay', authorization, staff, validateStoreAccess, storeCredit.pay)
router.post('/debt/:id/write-off', authorization, requireRole('super_admin'), validateStoreAccess, storeCredit.writeOff)

module.exports = router
