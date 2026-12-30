'use strict'
const db = require('../../db/models')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { createJournalEntry, ensureDefaultAccounts, findOrCreateAccount } = require('./accountingService')

// BR-FIN-014: what an outlet owned and owed on the morning of a day, typed in
// once. The amounts are the real ones, so only the gap with what the books
// already say up to the day before is booked; the other side is Owner Capital.
// An empty field means "not given" and leaves that account alone; 0 is an
// answer and brings the account to zero.
const SOURCE = 'opening_balance'
const REVERSAL = 'opening_balance_reversal'
const CAPITAL = '3000'
const FIELDS = {
  cash: { code: '1000', side: 1 },
  bank: { code: '1400', side: 1 },
  stock: { code: '1200', side: 1 },
  // worth now, so what is written off already counts
  fixedAssets: { code: '1300', less: '1390', side: 1 },
  debts: { code: '2000', side: -1 }
}
const MAX_AMOUNT = 999999999999

const round = (v) => Math.round((Number(v) || 0) * 100) / 100

const fail = (status, code, message, extra = {}) =>
  Object.assign(new Error(message), { status, code, ...extra })

const isRealDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

const checkDate = async (store, date, transaction) => {
  if (!isRealDate(date) || date < '2000-01-01') {
    throw fail(400, 'INVALID_DATE', 'A valid date (YYYY-MM-DD) is required', { field: 'date' })
  }
  const today = getStoreLocalDate(await resolveStoreTimezone(store, { transaction }))
  if (date > today) {
    throw fail(400, 'DATE_IN_FUTURE', 'The date cannot be in the future', { field: 'date' })
  }
}

const readAmounts = (body) => {
  const amounts = {}
  for (const field of Object.keys(FIELDS)) {
    const raw = body[field]
    if (raw === undefined || raw === null || raw === '') continue
    const value = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN
    if (!Number.isFinite(value) || value < 0 || value > MAX_AMOUNT) {
      throw fail(400, 'INVALID_AMOUNT', `${field} must be an amount of 0 or more`, { field })
    }
    amounts[field] = round(value)
  }
  if (Object.keys(amounts).length === 0) {
    throw fail(400, 'NOTHING_GIVEN', 'Fill in at least one amount')
  }
  return amounts
}

/** Balance per field from every booked entry before `date`. */
const bookedBefore = async (store, date, transaction) => {
  const rows = await db.sequelize.query(
    `SELECT a.code, SUM(l.debit - l.credit) AS net
       FROM journal_entry e
       JOIN journal_entry_line l ON l."journalEntry" = e.id AND l."deletedAt" IS NULL
       JOIN account a ON a.id = l.account
      WHERE e.store = :store AND e.date < :date AND e."deletedAt" IS NULL
        AND e.status IN ('posted', 'reversed') AND a.code IN (:codes)
      GROUP BY a.code`,
    {
      replacements: { store, date, codes: Object.values(FIELDS).flatMap((f) => [f.code, f.less].filter(Boolean)) },
      type: db.sequelize.QueryTypes.SELECT,
      transaction
    }
  )
  const net = new Map(rows.map((r) => [r.code, Number(r.net)]))
  return Object.fromEntries(
    Object.entries(FIELDS).map(([field, { code, less, side }]) => [
      field,
      round(side * ((net.get(code) || 0) + (net.get(less) || 0))) || 0
    ])
  )
}

const activeEntry = (store, transaction) =>
  db.journal_entry.findOne({
    where: { store, sourceType: SOURCE, status: 'posted' },
    include: [
      {
        model: db.journal_entry_line,
        as: 'lines',
        include: [{ model: db.account, as: 'accountData', attributes: ['id', 'code', 'name'] }]
      }
    ],
    transaction
  })

// Two saves for one outlet take turns here; the second one sees the first.
const lockStore = (store, transaction) =>
  db.sequelize.query('SELECT id FROM location WHERE id = :store FOR NO KEY UPDATE', {
    replacements: { store },
    transaction
  })

const create = async ({ store, body, userId }) => {
  // Outside the transaction: createJournalEntry provisions a new outlet's
  // accounts on its own connection, which would wait forever for ours.
  await ensureDefaultAccounts(store, userId)
  return db.sequelize.transaction(async (transaction) => {
    await checkDate(store, body.date, transaction)
    const amounts = readAmounts(body)
    await lockStore(store, transaction)
    if (await activeEntry(store, transaction)) {
      throw fail(409, 'OPENING_BALANCE_EXISTS', 'This outlet already has an opening balance')
    }
    const booked = await bookedBefore(store, body.date, transaction)
    const lines = []
    let toCapital = 0
    for (const [field, amount] of Object.entries(amounts)) {
      const { code, side } = FIELDS[field]
      const debit = round(side * (amount - booked[field]))
      if (debit === 0) continue
      const account = await findOrCreateAccount(store, code, {}, userId, { transaction })
      lines.push({ account: account.id, debit: Math.max(debit, 0), credit: Math.max(-debit, 0) })
      toCapital = round(toCapital + debit)
    }
    if (lines.length === 0) {
      throw fail(400, 'NOTHING_TO_BOOK', 'The books already show these amounts')
    }
    if (toCapital !== 0) {
      const capital = await findOrCreateAccount(store, CAPITAL, {}, userId, { transaction })
      lines.push({
        account: capital.id,
        debit: Math.max(-toCapital, 0),
        credit: Math.max(toCapital, 0)
      })
    }
    // (store, sourceType, referenceId) is unique: the n-th opening balance of
    // this outlet, counting the ones that were cancelled.
    const nth = await db.journal_entry.count({
      where: { store, sourceType: SOURCE },
      paranoid: false,
      transaction
    })
    return createJournalEntry({
      store,
      date: body.date,
      description: 'Saldo awal',
      sourceType: SOURCE,
      referenceId: nth + 1,
      lines,
      createdBy: userId,
      transaction
    })
  })
}

// Dated like the entry it cancels: a wrong opening balance was never true, so
// no report between the two days may keep showing it.
const cancel = async ({ store, userId }) =>
  db.sequelize.transaction(async (transaction) => {
    await lockStore(store, transaction)
    const entry = await activeEntry(store, transaction)
    if (!entry) throw fail(404, 'OPENING_BALANCE_NOT_FOUND', 'This outlet has no opening balance')
    // Those assets have no purchase of their own in the books.
    const listed = await db.fixed_asset.count({
      where: { store, paidFrom: 'opening', status: ['active', 'disposed'] },
      transaction
    })
    if (listed) {
      throw fail(409, 'OPENING_BALANCE_HAS_ASSETS', 'Cancel the assets taken from the opening balance first')
    }
    const reversal = await createJournalEntry({
      store,
      date: entry.date,
      description: `Pembatalan ${entry.entryNumber}`,
      sourceType: REVERSAL,
      referenceId: entry.id,
      lines: entry.lines.map((l) => ({ account: l.account, debit: l.credit, credit: l.debit })),
      createdBy: userId,
      transaction
    })
    await entry.update({ status: 'reversed', modifiedBy: userId }, { transaction })
    return { entry, reversal }
  })

module.exports = { activeEntry, bookedBefore, cancel, checkDate, create }
