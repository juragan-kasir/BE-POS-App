'use strict'
const crypto = require('crypto')
const db = require('../db/models')

const TTL_MS = 30 * 1000

/**
 * Route middleware for "create" forms whose controller checks the name first
 * and then inserts. Two requests at the same moment (a double click, or a
 * retry after a lost signal) both passed that check and saved the record twice.
 *
 * Holds a short lease per business + name in scheduler_lock while the request
 * runs, like utils/schedulerLock. The second request gets 409; once the first
 * has answered, the controller's own check says the name is taken.
 *
 * @param {string} entity   part of the lease key, e.g. 'category'
 * @param {(body: object) => unknown} nameOf  the unique value in the body
 * @param {{ holdMs?: number }} [options]  keep the lease this long after a
 *   successful save. For records whose name may repeat (ingredient, supplier):
 *   nothing else would stop the second click that arrives just after the first.
 */
module.exports = (entity, nameOf, { holdMs = 0 } = {}) => async (req, res, next) => {
  const value = String(nameOf(req.body || {}) ?? '').trim().toLowerCase()
  if (!value) return next()

  const scope = req.user?.tenantId ?? `store-${req.user?.store ?? 'none'}`
  const name = `save:${entity}:${crypto.createHash('sha256').update(`${scope}:${value}`).digest('hex').slice(0, 40)}`
  const holder = crypto.randomUUID()

  let rows
  try {
    rows = await db.sequelize.query(
      `INSERT INTO scheduler_lock (name, "lockedUntil", "lockedBy", "updatedAt")
       VALUES (:name, :until, :holder, NOW())
       ON CONFLICT (name) DO UPDATE
         SET "lockedUntil" = :until, "lockedBy" = :holder, "updatedAt" = NOW()
         WHERE scheduler_lock."lockedUntil" IS NULL OR scheduler_lock."lockedUntil" < :now
       RETURNING name`,
      {
        replacements: { name, holder, now: new Date(), until: new Date(Date.now() + TTL_MS) },
        type: db.sequelize.QueryTypes.SELECT
      }
    )
  } catch (err) {
    // The lease only narrows a race; saving must not depend on it.
    console.error('oneSaveAtATime:', err.message)
    return next()
  }
  if (rows.length === 0) {
    return res.status(409).json({
      success: false,
      code: 'SAVE_IN_PROGRESS',
      message: 'Data yang sama sedang disimpan. Cek daftarnya dulu sebelum menyimpan lagi.'
    })
  }

  let released
  const release = () => {
    if (released) return released
    const hold = holdMs > 0 && res.statusCode < 300
    released = db.sequelize
      .query(
        hold
          ? 'UPDATE scheduler_lock SET "lockedUntil" = :until WHERE name = :name AND "lockedBy" = :holder'
          : `DELETE FROM scheduler_lock WHERE (name = :name AND "lockedBy" = :holder)
             OR (name LIKE 'save:%' AND "lockedUntil" < NOW() - INTERVAL '1 hour')`,
        { replacements: { name, holder, until: new Date(Date.now() + holdMs) } }
      )
      .catch((err) => console.error('oneSaveAtATime release:', err.message))
    return released
  }

  // Release before the answer goes out: a serverless instance may be frozen
  // right after it, and the user may correct the form and save again at once.
  const json = res.json.bind(res)
  res.json = (body) => {
    release().then(() => json(body))
    return res
  }
  res.on('close', release)
  return next()
}
