'use strict'
const db = require('../../db/models')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { activeEntry: openingEntry } = require('./openingBalanceService')
const fixedAssets = require('./fixedAssetService')
const loans = require('./loanService')

// Wear belongs to the assets it lowers: one line "what the assets are worth".
const SHOWN_UNDER = { 1390: '1300' }

/** BR-FIN-021: what one outlet has and owes today, from the books. */
const overview = async (store) => {
  await fixedAssets.bookDepreciation([store])
  const today = getStoreLocalDate(await resolveStoreTimezone(store))
  const [rows, opening, assets, debts] = await Promise.all([
    db.sequelize.query(
      `SELECT a.code, a.name, a.type, SUM(l.debit - l.credit)::float8 AS net
         FROM journal_entry e
         JOIN journal_entry_line l ON l."journalEntry" = e.id AND l."deletedAt" IS NULL
         JOIN account a ON a.id = l.account
        WHERE e.store = :store AND e.date <= :today AND e."deletedAt" IS NULL
          AND e.status IN ('posted', 'reversed') AND a.type IN ('asset', 'liability')
        GROUP BY a.code, a.name, a.type ORDER BY a.code`,
      { replacements: { store, today }, type: db.sequelize.QueryTypes.SELECT }
    ),
    openingEntry(store),
    fixedAssets.list(store),
    loans.list(store)
  ])
  const group = (type, side) => {
    const lines = new Map()
    for (const row of rows.filter((r) => r.type === type)) {
      const code = SHOWN_UNDER[row.code] || row.code
      const line = lines.get(code) || { code, name: row.name, amount: 0 }
      line.amount = Math.round((line.amount + side * row.net) * 100) / 100
      lines.set(code, line)
    }
    return [...lines.values()].filter((l) => l.amount !== 0)
  }
  const total = (lines) => Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100
  const has = group('asset', 1)
  const owes = group('liability', -1)
  return {
    today,
    opening: opening ? { date: opening.date } : null,
    has,
    owes,
    totalHas: total(has),
    totalOwes: total(owes),
    net: Math.round((total(has) - total(owes)) * 100) / 100,
    assets,
    loans: debts
  }
}

module.exports = { overview }
