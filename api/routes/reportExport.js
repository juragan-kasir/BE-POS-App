'use strict'
const express = require('express')
const router = express.Router()
const reportExportController = require('../controller/reportExport')
const authorization = require('../../utils/authorization')
const { validateStoreAccess } = require('../../utils/storeValidation')
const { createUserEndpointLimiter } = require('../../utils/rateLimiters')
const { requireReportMenu } = require('../../utils/reportMenuGate')

const reportExportLimiter = createUserEndpointLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20
})
// Opening a report on screen is everyday use: every date or report the owner
// picks is one request, so it gets its own, wider limit than file exports.
const reportViewLimiter = createUserEndpointLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300
})

router.get(
  '/export/:key',
  authorization,
  validateStoreAccess,
  requireReportMenu,
  reportExportLimiter,
  reportExportController.exportOne
)
router.get(
  '/data/:key',
  authorization,
  validateStoreAccess,
  requireReportMenu,
  reportViewLimiter,
  reportExportController.reportData
)

module.exports = router
