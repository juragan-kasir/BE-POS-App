'use strict'

const { isDeepStrictEqual } = require('node:util')
const { z } = require('zod')
const db = require('../../db/models')
const { recordAudit } = require('../../utils/auditLog')
const { changesBetween } = require('../../utils/auditView')
const { isEmailConfigured } = require('../../utils/emailService')
const {
  SCHEMAS,
  DEFAULTS,
  SECTIONS,
  view,
  readSettings,
  publicSettings
} = require('../service/platformSettings')

const { publicState } = require('../service/demoSignup')

const HISTORY = 10
const AUDIT = { action: 'update_setting', entity: 'platform_setting' }

const internalError = (res, label, err) => {
  console.error(`[platform] ${label} failed:`, err)
  return res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    message: 'Internal Server Error'
  })
}

// GET /platform/settings. The history comes along because the Console audit
// page lists only rows that belong to a tenant; these belong to none.
async function getSettings(_req, res) {
  try {
    const [sections, rows] = await Promise.all([
      readSettings(),
      db.auditLog.findAll({
        where: AUDIT,
        order: [['id', 'DESC']],
        limit: HISTORY
      })
    ])
    return res.status(200).json({
      sections,
      smtpConfigured: isEmailConfigured(),
      history: rows.map((row) => ({
        id: row.id,
        at: row.createdAt,
        actor: row.userName,
        section: row.newValues?.section ?? null,
        reason: row.reason,
        changes: changesBetween(row.oldValues?.value, row.newValues?.value)
      }))
    })
  } catch (err) {
    return internalError(res, 'read settings', err)
  }
}

// PUT /platform/settings/:section { value, version, reason }: the whole new
// section, not a patch. `version` is the one the form was loaded with.
async function updateSettings(req, res) {
  const { section } = req.params
  if (!SECTIONS.includes(section)) {
    return res
      .status(404)
      .json({ success: false, code: 'NOT_FOUND', message: 'Setting not found' })
  }
  const parsed = z
    .object({
      value: SCHEMAS[section],
      version: z.number().int().min(0),
      reason: z.string().trim().min(5).max(500)
    })
    .safeParse(req.body || {})
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      details: {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message
        }))
      }
    })
  }
  const { value, version, reason } = parsed.data

  try {
    const row = await db.sequelize.transaction(async (transaction) => {
      // The row must exist before it can be locked; a concurrent first save
      // waits here and then sees the version of the one that won.
      await db.platformSetting.bulkCreate(
        [{ section, value: DEFAULTS[section] }],
        {
          ignoreDuplicates: true,
          transaction
        }
      )
      const current = await db.platformSetting.findByPk(section, {
        transaction,
        lock: transaction.LOCK.UPDATE
      })
      if (current.version !== version) return null
      if (isDeepStrictEqual(current.value, value)) return current

      const previous = current.value
      await current.update(
        { value, version: version + 1, updatedBy: req.user?.userName ?? null },
        { transaction }
      )
      await recordAudit({
        actor: { type: 'USER', id: req.user?.id, name: req.user?.userName },
        req,
        ...AUDIT,
        description: `${AUDIT.action}: ${section}`,
        tenantId: null,
        reason,
        previousState: { section, value: previous },
        newState: { section, value },
        result: 'SUCCESS',
        source: 'platform-console',
        transaction
      })
      return current
    })
    if (!row) {
      return res.status(409).json({
        success: false,
        code: 'SETTINGS_CHANGED',
        message:
          'Setelan ini baru diubah orang lain. Muat ulang lalu coba lagi.'
      })
    }
    return res.status(200).json(view(section, row))
  } catch (err) {
    return internalError(res, 'update settings', err)
  }
}

// GET /public/site-settings (no login): read by the website.
async function getPublicSettings(_req, res) {
  try {
    const settings = {
      ...(await publicSettings()),
      demoSignup: await publicState()
    }
    res.set('Cache-Control', 'public, max-age=60')
    return res.status(200).json(settings)
  } catch (err) {
    return internalError(res, 'read public settings', err)
  }
}

module.exports = { getSettings, updateSettings, getPublicSettings }
