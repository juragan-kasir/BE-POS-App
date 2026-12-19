'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const { authorizationContextMiddleware } = require('../../utils/authorizationContextMiddleware')
const { requirePlatformAdmin } = require('../../utils/requirePlatformAdmin')
const { createUserEndpointLimiter } = require('../../utils/rateLimiters')
const controller = require('../controller/platform')

const router = express.Router()

// Availability lookups are cheap but enumerable, so cap them per platform
// admin (the gate below guarantees req.user before this limiter runs).
const availabilityLimiter = createUserEndpointLimiter({ windowMs: 60 * 1000, max: 60 })

// Platform console namespace (VC-01). Every route, current and future, sits
// behind this router-level gate: identity → resolved context → platform admin
// gate. A tenant/store scope (including a store-bound super_admin) is refused,
// so a new platform route cannot be added without the check.
router.use(authorization, authorizationContextMiddleware, requirePlatformAdmin)

router.get('/availability', availabilityLimiter, controller.availability)
router.get('/tenants', controller.listTenants)
router.post('/tenants/provision', controller.provisionTenant)
router.post('/tenants/:id/demo', controller.setDemo)

module.exports = router
