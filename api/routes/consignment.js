const express = require('express')
const { menuWriteGate } = require('../../utils/menuWriteGate')
const router = express.Router()

// Role Management checkboxes guard the writes (api/menuRouteMap.js)
router.use(menuWriteGate('consignment.js'))
const controller = require('../controller/consignment')
const authorization = require('../../utils/authorization')
const { requireRole } = require('../../utils/authorization')
const { validateStoreAccess } = require('../../utils/storeValidation')
const { validate } = require('../middleware/validate')
const { createConsignmentSchema, settleConsignmentSchema } = require('../validation/schemas')

const admins = [authorization, validateStoreAccess, requireRole('super_admin', 'admin')]

router.get('/', ...admins, controller.list)
router.post('/', ...admins, validate(createConsignmentSchema), controller.create)
router.post('/:id/settle', ...admins, validate(settleConsignmentSchema), controller.settle)
router.post('/:id/cancel', ...admins, controller.cancel)

module.exports = router
