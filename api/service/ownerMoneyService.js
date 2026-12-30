'use strict'
const crypto = require('crypto')
const db = require('../../db/models')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { FIELD_MAX } = require('../validation/fieldLimits')
const { createJournalEntry, ensureDefaultAccounts, findOrCreateAccount } = require('./accountingService')
const { activeEntry: openingEntry, bookedBefore, checkDate } = require('./openingBalanceService')

// BR-FIN-018: the four things an owner does with money that are neither a sale
// nor an expense. Money in the open drawer is a drawer movement (the cashier
// has to count it at the close); money in the bank or cash kept elsewhere goes
// straight into the books.
const SOURCE = 'owner_money'
const REVERSAL = 'owner_money_reversal'
const MAX_AMOUNT = 999999999999
const DAY_MS = 24 * 60 * 60 * 1000

const PLACES = { drawer: '1000', cash: '1000', bank: '1400' }
// `account` is the other side of the entry; a transfer has a place on both.
const KINDS = {
  draw: { account: '3200', out: true, label: 'Ambil uang pribadi' },
  capital: { account: '3000', out: false, label: 'Setor modal' },
  other_income: { account: '4900', out: false, label: 'Pemasukan lain' },
  transfer: { label: 'Pindah uang' }
}

const fail = (status, code, message, field) =>
  Object.assign(new Error(message), { status, code, ...(field && { field }) })

const oneOf = (value, options, field) => {
  if (typeof value === 'string' && Object.hasOwn(options, value)) return value
  throw fail(400, 'INVALID_CHOICE', `${field} must be one of ${Object.keys(options).join(', ')}`, field)
}

/** Checks the request and names where the money leaves and arrives. */
const read = (body) => {
  const kind = oneOf(body.kind, KINDS, 'kind')
  const amount = typeof body.amount === 'number' || typeof body.amount === 'string' ? Number(body.amount) : NaN
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw fail(400, 'INVALID_AMOUNT', 'amount must be a whole number above 0', 'amount')
  }
  const notes = String(body.notes ?? '').trim()
  if (notes.length > FIELD_MAX.TEXT) {
    throw fail(400, 'NOTES_TOO_LONG', `notes can be at most ${FIELD_MAX.TEXT} characters`, 'notes')
  }
  if (kind === 'other_income' && !notes) {
    throw fail(400, 'NOTES_REQUIRED', 'Say where the money came from', 'notes')
  }
  const key = String(body.idempotencyKey ?? '')
  if (key.length < 8 || key.length > 255) {
    throw fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey (8 to 255 characters) is required')
  }

  const takesOut = kind === 'transfer' || KINDS[kind].out
  const putsIn = kind === 'transfer' || !KINDS[kind].out
  const from = takesOut ? oneOf(body.from, PLACES, 'from') : null
  const to = putsIn ? oneOf(body.to, PLACES, 'to') : null
  if (from && from === to) throw fail(400, 'SAME_PLACE', 'Choose two different places', 'to')
  return { kind, amount, notes, key, from, to, date: body.date }
}

/** The drawer movement for money that leaves or enters the open drawer. */
const toMovement = ({ kind, amount, notes, key, from, to }) => {
  const reasonCode = {
    draw: 'owner_draw',
    capital: 'float_topup',
    other_income: 'other',
    // cash kept elsewhere is the same Cash account: moved, nothing to book
    transfer: [from, to].includes('bank') ? 'bank_drop' : 'change_fund'
  }[kind]
  return { type: from === 'drawer' ? 'cash_out' : 'cash_in', reasonCode, amount, notes, idempotencyKey: key }
}

const checkDay = async (store, { date, from, to }) => {
  await checkDate(store, date)
  if (from === 'drawer' || to === 'drawer') {
    const today = getStoreLocalDate(await resolveStoreTimezone(store))
    if (date !== today) throw fail(400, 'DRAWER_IS_TODAY', 'Money in the drawer is recorded today', 'date')
  }
  // The amounts of the opening balance already contain everything before it.
  const opening = await openingEntry(store)
  if (opening && date < opening.date) {
    throw fail(400, 'BEFORE_OPENING_BALANCE', `The opening balance of ${opening.date} already covers this day`, 'date')
  }
}

// (store, sourceType, referenceId) is unique, so the key of one form decides
// the reference: sending the same form again finds the entry already there.
const referenceOf = (key) => crypto.createHash('sha256').update(key).digest().readUInt32BE(0) >>> 1

const withLines = {
  model: db.journal_entry_line,
  as: 'lines',
  include: [{ model: db.account, as: 'accountData', attributes: ['id', 'code'] }]
}

/** What an entry says, read back from its lines. */
const fromEntry = (entry) => {
  const side = (field) => entry.lines.find((l) => Number(l[field]) > 0)?.accountData?.code
  const place = (code) => ({ 1000: 'cash', 1400: 'bank' })[code] || null
  const from = place(side('credit'))
  const to = place(side('debit'))
  const kind = Object.keys(KINDS).find((k) => KINDS[k].account && [side('credit'), side('debit')].includes(KINDS[k].account))
  return { kind: kind || 'transfer', from, to, amount: Number(entry.totalDebit) }
}

const record = async ({ store, money, userId }) => {
  const { kind, amount, notes, key, from, to, date } = money
  await ensureDefaultAccounts(store, userId)
  const referenceId = referenceOf(key)
  const replay = async () => {
    const entry = await db.journal_entry.findOne({
      where: { store, sourceType: SOURCE, referenceId },
      include: [withLines]
    })
    if (!entry) return null
    const was = fromEntry(entry)
    if (was.kind !== kind || was.amount !== amount || was.from !== from || was.to !== to || entry.date !== date) {
      throw fail(409, 'IDEMPOTENCY_KEY_REUSED', 'idempotencyKey already used for something else')
    }
    return { entry, replayed: true }
  }
  const before = await replay()
  if (before) return before

  const debit = await findOrCreateAccount(store, to ? PLACES[to] : KINDS[kind].account, {}, userId)
  const credit = await findOrCreateAccount(store, from ? PLACES[from] : KINDS[kind].account, {}, userId)
  try {
    const entry = await db.sequelize.transaction((transaction) =>
      createJournalEntry({
        store,
        date,
        description: notes || KINDS[kind].label,
        sourceType: SOURCE,
        referenceId,
        lines: [
          { account: debit.id, debit: amount, credit: 0 },
          { account: credit.id, debit: 0, credit: amount }
        ],
        createdBy: userId,
        transaction
      })
    )
    return { entry, replayed: false }
  } catch (error) {
    // Two sends at the same moment: the other one has it.
    const saved = error.name === 'SequelizeUniqueConstraintError' && (await replay())
    if (saved) return saved
    throw error
  }
}

// Dated like the entry it cancels, as with the opening balance: it never
// happened, so no report in between may keep showing it.
const cancel = async ({ store, id, userId }) =>
  db.sequelize.transaction(async (transaction) => {
    const entry = await db.journal_entry.findOne({
      where: { id, store, sourceType: SOURCE },
      transaction,
      lock: transaction.LOCK.UPDATE
    })
    if (!entry) throw fail(404, 'NOT_FOUND', 'Entry not found')
    if (entry.status !== 'posted') throw fail(409, 'ALREADY_CANCELLED', 'This entry is already cancelled')
    const lines = await db.journal_entry_line.findAll({ where: { journalEntry: entry.id }, transaction })
    const reversal = await createJournalEntry({
      store,
      date: entry.date,
      description: `Pembatalan ${entry.entryNumber}`,
      sourceType: REVERSAL,
      referenceId: entry.id,
      lines: lines.map((l) => ({ account: l.account, debit: l.credit, credit: l.debit })),
      createdBy: userId,
      transaction
    })
    await entry.update({ status: 'reversed', modifiedBy: userId }, { transaction })
    return { entry, reversal }
  })

const openRegister = (store) =>
  db.cashRegister.findOne({ where: { store, status: 'open' }, order: [['id', 'DESC']] })

const MOVEMENT_KIND = {
  owner_draw: 'draw',
  float_topup: 'capital',
  other: 'other_income',
  bank_drop: 'transfer',
  change_fund: 'transfer'
}

const fromMovement = (row) => {
  const kind = MOVEMENT_KIND[row.reasonCode]
  const other = { bank_drop: 'bank', change_fund: 'cash' }[row.reasonCode] || null
  const out = row.type === 'cash_out'
  return {
    id: `drawer-${row.id}`,
    movementId: row.id,
    kind,
    from: out ? 'drawer' : other,
    to: out ? other : 'drawer',
    amount: Number(row.amount),
    date: row.date,
    at: row.createdAt,
    notes: row.notes || '',
    status: row.status,
    by: row.by || null,
    // a closed drawer is counted; only an open one can still be corrected
    canCancel: row.status === 'active' && row.registerStatus === 'open'
  }
}

const nextDay = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)

/** Everything the Finance page of one outlet shows. */
const overview = async ({ store, startDate, endDate }) => {
  const timezone = await resolveStoreTimezone(store)
  const today = getStoreLocalDate(timezone)
  const end = endDate || today
  const start = startDate || `${end.slice(0, 7)}-01`
  for (const day of [start, end]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
      throw fail(400, 'INVALID_DATE', 'A valid date (YYYY-MM-DD) is required')
    }
  }
  const select = (sql, replacements = {}) =>
    db.sequelize.query(sql, {
      replacements: { store, timezone, start, end, ...replacements },
      type: db.sequelize.QueryTypes.SELECT
    })

  const [register, opening, balances, entries, movements, waitingMovements, variances] = await Promise.all([
    openRegister(store),
    openingEntry(store),
    bookedBefore(store, nextDay(today)),
    db.journal_entry.findAll({
      where: { store, sourceType: SOURCE, date: { [db.Sequelize.Op.between]: [start, end] } },
      include: [withLines]
    }),
    select(
      `SELECT m.*, r.status AS "registerStatus", u."fullName" AS by,
              to_char(m."createdAt" AT TIME ZONE :timezone, 'YYYY-MM-DD') AS date
         FROM cash_movement m
         JOIN cash_register r ON r.id = m."cashRegisterId"
         LEFT JOIN "user" u ON u.id = m."createdBy"
        WHERE m.store = :store AND m."reversalOfId" IS NULL
          AND m."reasonCode"::text IN (:reasons)
          AND NOT (m."reasonCode" = 'other' AND m.type = 'cash_out')
          AND (m."createdAt" AT TIME ZONE :timezone)::date BETWEEN :start AND :end`,
      { reasons: Object.keys(MOVEMENT_KIND) }
    ),
    select(
      `SELECT m.id, m.type, m."reasonCode", m.amount, m.notes, m."createdAt" AS at, u."fullName" AS by
         FROM cash_movement m
         JOIN cash_register r ON r.id = m."cashRegisterId" AND r.status = 'open'
         LEFT JOIN "user" u ON u.id = m."createdBy"
        WHERE m.store = :store AND m.status = 'pending_approval' ORDER BY m.id`
    ),
    select(
      `SELECT r.id, r."closedAt", r."expectedCash", r."closingBalance", r.variance, r.notes, u."fullName" AS by
         FROM cash_register r LEFT JOIN "user" u ON u.id = r."user"
        WHERE r.store = :store AND r.status = 'closed' AND r."varianceApprovalStatus" = 'pending_approval'
        ORDER BY r."closedAt" DESC LIMIT 50`
    )
  ])

  const names = new Map(
    (
      await db.user.findAll({
        where: { id: [...new Set(entries.map((e) => e.createdBy).filter(Boolean))] },
        attributes: ['id', 'fullName']
      })
    ).map((u) => [u.id, u.fullName])
  )
  const rows = [
    ...entries.map((e) => ({
      id: `books-${e.id}`,
      ...fromEntry(e),
      date: e.date,
      at: e.createdAt,
      notes: e.description || '',
      status: e.status === 'posted' ? 'active' : 'reversed',
      by: names.get(e.createdBy) || null,
      canCancel: e.status === 'posted'
    })),
    ...movements.map(fromMovement)
  ].sort((a, b) => b.date.localeCompare(a.date) || new Date(b.at) - new Date(a.at))

  return {
    today,
    startDate: start,
    endDate: end,
    drawer: register ? { id: register.id, openedAt: register.openedAt } : null,
    opening: opening ? { date: opening.date, entryNumber: opening.entryNumber } : null,
    balances: { cash: balances.cash, bank: balances.bank },
    rows,
    waiting: {
      movements: waitingMovements.map((m) => ({ ...m, amount: Number(m.amount) })),
      variances: variances.map((v) => ({
        ...v,
        expectedCash: Number(v.expectedCash),
        closingBalance: Number(v.closingBalance),
        variance: Number(v.variance)
      }))
    }
  }
}

module.exports = { cancel, checkDay, openRegister, overview, read, record, toMovement }
