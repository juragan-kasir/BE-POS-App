'use strict'

// VC-01: platform console endpoints are reachable only by a platform
// administrator. `isPlatformAdmin` comes from the resolved authorization
// context (utils/authContext.js), so a store-bound super_admin or any tenant
// role is refused — the platform namespace never follows a tenant scope.
function requirePlatformAdmin(req, res, next) {
  if (req.authContext?.isPlatformAdmin === true) return next()
  return res.status(403).json({
    success: false,
    code: 'PLATFORM_ONLY',
    message: 'Only a platform administrator may use this endpoint'
  })
}

module.exports = { requirePlatformAdmin }
