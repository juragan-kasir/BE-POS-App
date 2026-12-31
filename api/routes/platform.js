'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const { authorizationContextMiddleware } = require('../../utils/authorizationContextMiddleware')
const { requirePlatformAdmin } = require('../../utils/requirePlatformAdmin')
const { createUserEndpointLimiter } = require('../../utils/rateLimiters')
const { skipDemoLimits } = require('../../utils/demoLimits')
const controller = require('../controller/platform')
const settings = require('../controller/platformSettings')

const router = express.Router()

// Availability lookups are cheap but enumerable, so cap them per platform
// admin (the gate below guarantees req.user before this limiter runs).
const availabilityLimiter = createUserEndpointLimiter({ windowMs: 60 * 1000, max: 60 })
// Access/credential writes (G5/G6): a reset returns a plaintext password, so a
// misused platform token cannot sweep tenants faster than a person would.
const sensitiveLimiter = createUserEndpointLimiter({ windowMs: 60 * 1000, max: 10 })

// Platform console namespace (VC-01). Every route, current and future, sits
// behind this router-level gate: identity → resolved context → platform admin
// gate. A tenant/store scope (including a store-bound super_admin) is refused,
// so a new platform route cannot be added without the check.
router.use(authorization, authorizationContextMiddleware, requirePlatformAdmin)
// Demo limits bind the visitor, not the platform team.
router.use(skipDemoLimits)

router.get('/availability', availabilityLimiter, controller.availability)
router.get('/tenants', controller.listTenants)
router.get('/owners', controller.listOwners)
// VC-01 G4: cross-tenant audit trail + filters for the Console.
router.get('/audit', controller.listAudit)
router.post('/tenants/provision', controller.provisionTenant)
router.post('/tenants/:id/demo', controller.setDemo)
// VC-01 G5/G6: detail, suspend/reactivate, owner password reset.
router.get('/tenants/:id', controller.getTenant)
// CON-1: links of the vertical apps, from the same source as provisioning.
router.get('/apps', controller.listApps)
// ENT-1 (DR-34): module catalogue and the modules a tenant owns.
router.get('/modules', controller.moduleCatalog)
router.get('/tenants/:id/modules', controller.getTenantModules)
router.put('/tenants/:id/modules', sensitiveLimiter, controller.setTenantModules)
// CON-4: edit tenant identity (name, city, phone) with a mandatory reason.
router.patch('/tenants/:id', sensitiveLimiter, controller.updateTenant)
// CON-5: add an outlet (tenant businessType) with a mandatory reason.
router.post('/tenants/:id/outlets', sensitiveLimiter, controller.createOutlet)
// CON-6: add an owner account with a mandatory reason (password once).
router.post('/tenants/:id/owners', sensitiveLimiter, controller.addOwner)
router.post('/tenants/:id/suspend', sensitiveLimiter, controller.suspendTenant)
router.post('/tenants/:id/reactivate', sensitiveLimiter, controller.reactivateTenant)
router.post('/tenants/:id/owner/reset-password', sensitiveLimiter, controller.resetOwnerPassword)
router.post('/tenants/:id/owners/:ownerId/reset-password', sensitiveLimiter, controller.resetOwnerPassword)
// CON-9B: the password the owner dictates to the admin; never sent back.
router.post('/tenants/:id/owners/:ownerId/set-password', sensitiveLimiter, controller.setOwnerPassword)
// CON-9A: a one-time link with which the owner sets their own password.
router.post('/tenants/:id/owners/:ownerId/password-link', sensitiveLimiter, controller.createPasswordLink)
// CON-7: reset the outlet owner PIN (laundry/salon) with a mandatory reason.
router.post('/tenants/:id/owner/reset-pin', sensitiveLimiter, controller.resetOwnerPin)
// Platform settings: plan prices, contact, e-mail identity, demo limits.
router.get('/settings', settings.getSettings)
router.put('/settings/:section', settings.updateSettings)

module.exports = router
