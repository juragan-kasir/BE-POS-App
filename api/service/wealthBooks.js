'use strict'
const db = require('../../db/models')
const { FIELD_MAX } = require('../validation/fieldLimits')
const { createJournalEntry, ensureDefaultAccounts, findOrCreateAccount } = require('./accountingService')

// Shared by the fixed assets and the loans of an outlet: reading a form,
// replaying one that was sent twice, and writing or undoing its journal.
const MAX_AMOUNT = 999999999999
const PLACES = { cash: '1000', bank: '1400' }

const fail = (status, code, message, field) =>
  Object.assign(new Error(message), { status, code, ...(field && { field }) })

const wholeAmount = (value, field, { min = 1 } = {}) => {
  const n = value !== '' && ['number', 'string'].includes(typeof value) ? Number(value) : NaN
  if (Number.isInteger(n) && n >= min && n <= MAX_AMOUNT) return n
  throw fail(400, 'INVALID_AMOUNT', `${field} must be a whole number of at least ${min}`, field)
}

const oneOf = (value, options, field) => {
  if (options.includes(value)) return value
  throw fail(400, 'INVALID_CHOICE', `${field} must be one of ${options.join(', ')}`, field)
}

const text = (value, field, { max = FIELD_MAX.TEXT, required = false } = {}) => {
  const s = String(value ?? '').trim()
  if (required && !s) throw fail(400, 'REQUIRED', `${field} is required`, field)
  if (s.length > max) throw fail(400, 'TOO_LONG', `${field} can be at most ${max} characters`, field)
  return s
}

const formKey = (value) => {
  const key = String(value ?? '')
  if (key.length >= 8 && key.length <= 255) return key
  throw fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey (8 to 255 characters) is required')
}

const rowId = (value) => (/^\d{1,9}$/.test(String(value)) ? Number(value) : 0)

const lockRow = async (model, { id, store }, transaction) => {
  const row = await db[model].findOne({
    where: { id: rowId(id), store },
    transaction,
    lock: transaction.LOCK.UPDATE
  })
  if (!row || row.status === 'cancelled') throw fail(404, 'NOT_FOUND', 'Entry not found')
  return row
}

/** Saves a form once: the same key sent again answers with the first row. */
const saveOnce = async ({ model, store, values, write }) => {
  const replay = async () => {
    const row = await db[model].findOne({ where: { store, idempotencyKey: values.idempotencyKey } })
    if (!row) return null
    const same = Object.entries(values).every(([field, value]) =>
      typeof value === 'number' ? Number(row[field]) === value : (row[field] ?? null) === (value ?? null)
    )
    if (!same) throw fail(409, 'IDEMPOTENCY_KEY_REUSED', 'idempotencyKey already used for something else')
    return { row, replayed: true }
  }
  const before = await replay()
  if (before) return before
  try {
    return { row: await db.sequelize.transaction(write), replayed: false }
  } catch (error) {
    // Two sends at the same moment: the other one has it.
    const saved = error.name === 'SequelizeUniqueConstraintError' && (await replay())
    if (saved) return saved
    throw error
  }
}

/**
 * Account ids by code. Call it before opening a transaction: a missing account
 * is created on its own connection.
 */
const accountsFor = async (store, codes, userId) => {
  await ensureDefaultAccounts(store, userId)
  const ids = {}
  for (const code of codes) ids[code] = (await findOrCreateAccount(store, code, {}, userId)).id
  return ids
}

/** `sides`: [code, amount] pairs, a debit above zero and a credit below. */
const post = ({ store, accounts, date, description, sourceType, referenceId, sides, userId, transaction }) =>
  createJournalEntry({
    store,
    date,
    description,
    sourceType,
    referenceId,
    lines: sides
      .filter(([, amount]) => amount !== 0)
      .map(([code, amount]) => ({
        account: accounts[code],
        debit: Math.max(amount, 0),
        credit: Math.max(-amount, 0),
        description
      })),
    createdBy: userId,
    transaction
  })

// Dated like the entry it undoes, as everywhere in the Finance menu: what was
// cancelled never happened, so no report in between may keep showing it.
const undo = async ({ store, where, sourceType, userId, transaction }) => {
  const entries = await db.journal_entry.findAll({
    where: { ...where, store, status: 'posted' },
    include: [{ model: db.journal_entry_line, as: 'lines' }],
    order: [['id', 'ASC']],
    transaction
  })
  for (const entry of entries) {
    await createJournalEntry({
      store,
      date: entry.date,
      description: `Pembatalan ${entry.entryNumber}`,
      sourceType,
      referenceId: entry.id,
      lines: entry.lines.map((l) => ({ account: l.account, debit: l.credit, credit: l.debit })),
      createdBy: userId,
      transaction
    })
    await entry.update({ status: 'reversed', modifiedBy: userId }, { transaction })
  }
}

module.exports = { PLACES, accountsFor, fail, formKey, lockRow, oneOf, post, rowId, saveOnce, text, undo, wholeAmount }
