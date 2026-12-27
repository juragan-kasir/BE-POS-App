'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const { authorizationContextMiddleware } = require('../../utils/authorizationContextMiddleware')
const controller = require('../controller/authorizationContext')

const router = express.Router()

// All context routes require authentication + server-side context resolution.
router.get('/context', authorization, authorizationContextMiddleware, controller.getContext)
// Without the context middleware: a session whose selected business was closed
// must still be able to open another one. The switch validates by itself.
router.post('/context/tenant', authorization, controller.selectTenant)
router.post('/context/store', authorization, authorizationContextMiddleware, controller.selectStore)
router.delete('/context', authorization, authorizationContextMiddleware, controller.clearContext)

module.exports = router
