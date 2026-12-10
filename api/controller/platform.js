'use strict'

const { provisionTenantSchema } = require('../validation/platformSchemas')
const { provision } = require('../service/tenantProvisioningService')

const IDEMPOTENCY_KEY_MAX = 255

// POST /platform/tenants/provision  (vc01-g1)
async function provisionTenant(req, res) {
  const idempotencyKey = String(req.get('Idempotency-Key') || '').trim()
  if (!idempotencyKey || idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
    return res.status(422).json({
      success: false,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: `Idempotency-Key header is required (1-${IDEMPOTENCY_KEY_MAX} chars)`
    })
  }

  const parsed = provisionTenantSchema.safeParse(req.body || {})
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      }
    })
  }

  const actor = {
    userId: req.user?.id,
    // The platform gate already proved isPlatformAdmin; the membership service
    // only accepts platform_admin to introduce a previously unrelated owner.
    role: 'platform_admin',
    tenantId: req.authContext?.activeTenantId ?? null,
    storeId: req.authContext?.activeStoreId ?? null
  }

  try {
    const result = await provision({ req, actor, idempotencyKey, input: parsed.data })
    return res.status(result.status).json(result.body)
  } catch (err) {
    if (err?.status && err?.body) return res.status(err.status).json(err.body)
    console.error('[platform] provision tenant failed:', err)
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Internal Server Error' })
  }
}

module.exports = { provisionTenant }
