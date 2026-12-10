'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const { authorizationContextMiddleware } = require('../../utils/authorizationContextMiddleware')
const { requirePlatformAdmin } = require('../../utils/requirePlatformAdmin')
const controller = require('../controller/platform')

const router = express.Router()

// Platform console namespace (VC-01). Identity → resolved context → platform
// admin gate. Never reachable with a tenant/store scope, so a store-bound
// super_admin is refused here.
const gate = [authorization, authorizationContextMiddleware, requirePlatformAdmin]

router.post('/tenants/provision', ...gate, controller.provisionTenant)

module.exports = router
