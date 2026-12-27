'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const { withTestTenant } = require('../test-helpers/fixtures')
const db = require('../db/models')
const accounting = require('../api/service/accountingService')

// A shop that opens at 05:30 WIB sells while the UTC server is still on
// yesterday's date. Its journals belong to the shop's day.

const S = Date.now()
const DAWN = '2026-12-26T22:30:00.000Z' // 27 Dec 05:30 WIB, 27 Dec 07:30 WIT
let jakarta, jayapura

const mk = async (name, timezone) =>
  db.location.create(await withTestTenant({ name: `JSD_${name}_${S}`, status: 'active', timezone }))
const lines = async (store) => {
  await accounting.ensureDefaultAccounts(store.id)
  const accounts = await db.account.findAll({ where: { store: store.id, code: ['1000', '4000'] }, order: [['code', 'ASC']] })
  return [{ account: accounts[0].id, debit: 1000 }, { account: accounts[1].id, credit: 1000 }]
}
const dayOf = async (store, date, referenceId) => {
  const entry = await accounting.createJournalEntry({
    store: store.id, date, sourceType: 'order', referenceId, lines: await lines(store)
  })
  await entry.reload()
  return entry.date
}

beforeAll(async () => {
  jakarta = await mk('WIB', 'Asia/Jakarta')
  jayapura = await mk('WIT', 'Asia/Jayapura')
})
afterAll(() => db.sequelize.close())

test('a sale at dawn is booked on the shop\'s day', async () => {
  expect(await dayOf(jakarta, new Date(DAWN), 1)).toBe('2026-12-27')
  expect(await dayOf(jakarta, DAWN, 2)).toBe('2026-12-27')
})

test('just before midnight stays on the same day, per time zone', async () => {
  const late = new Date('2026-12-27T16:30:00.000Z') // 23:30 WIB, 01:30 WIT next day
  expect(await dayOf(jakarta, late, 3)).toBe('2026-12-27')
  expect(await dayOf(jayapura, late, 4)).toBe('2026-12-28')
})

test('a plain calendar date is kept, also after the outbox turned it into a Date', async () => {
  expect(await dayOf(jakarta, '2026-12-27', 5)).toBe('2026-12-27')
  expect(await dayOf(jakarta, new Date('2026-12-27'), 6)).toBe('2026-12-27')
})

test('an unreadable date fails instead of landing on today', async () => {
  await expect(dayOf(jakarta, new Date('not-a-date'), 7)).rejects.toThrow('Invalid journal date')
})
