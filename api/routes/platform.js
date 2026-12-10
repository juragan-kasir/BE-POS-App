'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const { authorizationContextMiddleware } = require('../../utils/authorizationContextMiddleware')
const { requirePlatformAdmin } = require('../../utils/requirePlatformAdmin')
const controller = require('../controller/platform')

const router = express.Router()

// Platform console namespace (VC-01). Every route, current and future, sits
// behind this router-level gate: identity → resolved context → platform admin
// gate. A tenant/store scope (including a store-bound super_admin) is refused,
// so a new platform route cannot be added without the check.
router.use(authorization, authorizationContextMiddleware, requirePlatformAdmin)

router.post('/tenants/provision', controller.provisionTenant)

module.exports = router
