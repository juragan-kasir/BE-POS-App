'use strict'

const bcrypt = require('bcrypt')
const db = require('../../db/models')

// Shared owner PIN verification for verticals that let a cashier approve a
// money action with the outlet owner's PIN (salon BR-SLN-015, laundry
// BR-LDY-012). The PIN lives as a bcrypt hash in a vertical settings JSONB
// column; the model getter never exposes it (or the counters below).
//
// A 4–6 digit PIN has at most 1,000,000 values, so wrong attempts are counted
// per outlet: after MAX_FAILURES wrong PINs in a row the outlet refuses every
// PIN (even the right one) for LOCK_MINUTES. The check runs in its own
// transaction with the outlet row locked, so parallel guesses are serialized
// and every one is counted, and a refund that fails later still keeps the count.

const MAX_FAILURES = 5
const LOCK_MINUTES = 15
const BCRYPT_ROUNDS = 10

const rawSettings = (row, settingsKey) => {
  const value = row?.getDataValue(settingsKey)
  return value && typeof value === 'object' ? value : {}
}

const createOwnerPinService = ({
  settingsKey,
  makeError,
  invalidCode = 'OWNER_PIN_INVALID',
  lockedStatus = 429,
  notSetMessage = 'PIN owner outlet ini belum diatur',
  missingMessage = 'Masukkan PIN owner',
  invalidMessage = 'PIN owner salah'
}) => {
  /** New PIN: hash it, clear the attempt counters. Caller holds the row lock. */
  const setOwnerPin = async (row, pin, userId, transaction) => {
    const ownerPinHash = await bcrypt.hash(String(pin), BCRYPT_ROUNDS)
    await row.update(
      {
        [settingsKey]: {
          ...rawSettings(row, settingsKey),
          ownerPinHash,
          ownerPinSetAt: new Date().toISOString(),
          ownerPinFailures: 0,
          ownerPinLockedUntil: null
        },
        modifiedBy: userId
      },
      { transaction }
    )
  }

  /** Remove the PIN: a kasir can no longer approve with this outlet's PIN. */
  const clearOwnerPin = async (row, userId, transaction) => {
    // eslint-disable-next-line no-unused-vars
    const { ownerPinHash, ownerPinSetAt, ownerPinFailures, ownerPinLockedUntil, ...rest } = rawSettings(row, settingsKey)
    await row.update({ [settingsKey]: rest, modifiedBy: userId }, { transaction })
  }

  const lockedError = (until, now) => {
    const retryAfterSec = Math.max(1, Math.ceil((until - now) / 1000))
    const retryAfterMin = Math.max(1, Math.ceil((until - now) / 60000))
    return makeError(
      'OWNER_PIN_LOCKED',
      `PIN owner dikunci karena terlalu sering salah. Coba lagi dalam ${retryAfterMin} menit`,
      lockedStatus,
      { retryAfterSec, retryAfterMin }
    )
  }

  /**
   * Throws OWNER_PIN_NOT_SET (422), OWNER_PIN_LOCKED (lockedStatus) or the
   * vertical's invalid-PIN error (403); returns when `pin` is the outlet's PIN.
   */
  const verifyOwnerPin = async (storeId, pin, now = Date.now()) => {
    const failure = await db.sequelize.transaction(async (t) => {
      const row = await db.location.findByPk(storeId, {
        attributes: ['id', settingsKey],
        transaction: t,
        lock: t.LOCK.UPDATE
      })
      const settings = rawSettings(row, settingsKey)
      if (!settings.ownerPinHash) return makeError('OWNER_PIN_NOT_SET', notSetMessage, 422)

      const lockedUntil = settings.ownerPinLockedUntil ? Date.parse(settings.ownerPinLockedUntil) : 0
      if (lockedUntil > now) return lockedError(lockedUntil, now)
      // No PIN typed: ask for it, without spending an attempt.
      if (!pin) {
        return makeError(invalidCode, missingMessage, 403, {
          attemptsLeft: MAX_FAILURES - (Number(settings.ownerPinFailures) || 0)
        })
      }

      if (await bcrypt.compare(String(pin), settings.ownerPinHash)) {
        if (settings.ownerPinFailures || settings.ownerPinLockedUntil) {
          await row.update(
            { [settingsKey]: { ...settings, ownerPinFailures: 0, ownerPinLockedUntil: null } },
            { transaction: t }
          )
        }
        return null
      }

      // An expired lock starts a fresh count.
      const failures = (lockedUntil ? 0 : Number(settings.ownerPinFailures) || 0) + 1
      if (failures >= MAX_FAILURES) {
        const until = now + LOCK_MINUTES * 60 * 1000
        await row.update(
          {
            [settingsKey]: {
              ...settings,
              ownerPinFailures: 0,
              ownerPinLockedUntil: new Date(until).toISOString()
            }
          },
          { transaction: t }
        )
        return lockedError(until, now)
      }
      await row.update(
        { [settingsKey]: { ...settings, ownerPinFailures: failures, ownerPinLockedUntil: null } },
        { transaction: t }
      )
      return makeError(invalidCode, invalidMessage, 403, { attemptsLeft: MAX_FAILURES - failures })
    })
    // Thrown after commit, so the counted attempt is kept.
    if (failure) throw failure
  }

  return { setOwnerPin, clearOwnerPin, verifyOwnerPin }
}

module.exports = { MAX_FAILURES, LOCK_MINUTES, BCRYPT_ROUNDS, createOwnerPinService }
