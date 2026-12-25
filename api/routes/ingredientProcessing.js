const express = require('express')
const { menuWriteGate } = require('../../utils/menuWriteGate')
const router = express.Router()

// Role Management checkboxes guard the writes (api/menuRouteMap.js)
router.use(menuWriteGate('ingredientProcessing.js'))
const controller = require('../controller/ingredientProcessing')
const authorization = require('../../utils/authorization')
const { requireRole } = require('../../utils/authorization')
const { validateStoreAccess } = require('../../utils/storeValidation')
const { validate } = require('../middleware/validate')
const {
  createIngredientProcessingSchema,
  cancelIngredientProcessingSchema
} = require('../validation/schemas')

router.get('/', authorization, validateStoreAccess, controller.list)
router.get('/:id', authorization, validateStoreAccess, controller.detail)
router.post(
  '/',
  authorization,
  validateStoreAccess,
  requireRole('super_admin', 'admin'),
  validate(createIngredientProcessingSchema),
  controller.create
)
router.post(
  '/:id/cancel',
  authorization,
  validateStoreAccess,
  requireRole('super_admin', 'admin'),
  validate(cancelIngredientProcessingSchema),
  controller.cancel
)

module.exports = router
