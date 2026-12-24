'use strict'

const { z } = require('zod')
const db = require('../../db/models')
const { recordAudit } = require('../../utils/auditLog')
const { isDemoExpired } = require('../../utils/demoExpiry')
const { lockUserMemberships } = require('../../utils/membershipLocks')
const { revokeAllUserSessions } = require('../../utils/authorizationContextMiddleware')
const { disconnectUser } = require('../service/socket')
const { closeOpenLinks, findLiveLink } = require('../service/passwordLink')

const consumeSchema = z.object({
  token: z.string().min(1).max(200),
  newPassword: z.string().min(8, 'Password minimal 8 karakter').max(120, 'Password maksimal 120 karakter')
})

const validationFailed = (res, message) =>
  res.status(400).json({ success: false, code: 'VALIDATION_FAILED', message })

// POST /auth/password-link/consume  (CON-9A) — { token, newPassword }.
// Unknown, used, expired and no-longer-allowed links all answer
// TOKEN_INVALID, so the caller learns nothing about which it was.
async function consumePasswordLink(req, res) {
  const parsed = consumeSchema.safeParse(req.body || {})
  if (!parsed.success) return validationFailed(res, parsed.error.issues[0].message)
  const { token, newPassword } = parsed.data

  try {
    const outcome = await db.sequelize.transaction(async (transaction) => {
      const link = await findLiveLink(db, token, { transaction })
      if (!link) return { invalid: true }
      // Same lock order as the console actions: memberships, then user row.
      const memberships = await lockUserMemberships(db, link.userId, transaction)
      const membership = memberships.get(Number(link.tenantId))
      const user = await db.user.findByPk(link.userId, { transaction, lock: transaction.LOCK.UPDATE })
      const tenant = await db.tenant.findByPk(link.tenantId, { transaction })
      if (!user || !tenant || tenant.status !== 'active' || isDemoExpired(tenant)) return { invalid: true }
      if (!membership || membership.role !== 'tenant_admin' || membership.status !== 'ACTIVE') return { invalid: true }
      // Read again under the user lock: a parallel use, a newer link or a
      // reset may have closed it while this request waited.
      if (!(await findLiveLink(db, token, { transaction }))) return { invalid: true }
      if (newPassword.trim().toLowerCase() === String(user.userName).toLowerCase()) return { sameAsUserName: true }

      user.password = newPassword
      user.mustChangePassword = false
      user.resetToken = null
      user.resetTokenExpires = null
      await user.save({ transaction })
      await closeOpenLinks(db, user.id, transaction)
      await revokeAllUserSessions(db, user.id, { transaction })
      await recordAudit({
        actor: { type: 'USER', id: user.id, name: user.userName },
        req,
        action: 'owner_set_password',
        entity: 'user',
        entityId: user.id,
        description: `owner_set_password: owner ${user.userName} of tenant ${tenant.code}`,
        tenantId: tenant.id,
        result: 'SUCCESS',
        source: 'password-link',
        transaction
      })
      return { userId: user.id }
    })
    if (outcome.invalid) {
      return res.status(400).json({
        success: false,
        code: 'TOKEN_INVALID',
        message: 'Link sudah tidak berlaku. Minta link baru ke Juragan Kasir.'
      })
    }
    if (outcome.sameAsUserName) return validationFailed(res, 'Password tidak boleh sama dengan username')
    disconnectUser(outcome.userId)
    res.set('Cache-Control', 'no-store')
    return res.status(200).json({ success: true })
  } catch (err) {
    console.error('[auth] consume password link failed:', err.message)
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Internal Server Error' })
  }
}

module.exports = { consumePasswordLink }
