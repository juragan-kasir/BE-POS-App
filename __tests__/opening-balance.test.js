process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BR-FIN-014: an outlet states once what it owned and owed; the difference
// goes to Owner Capital. Profit never moves.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { createJournalEntry, findOrCreateAccount } = require('../api/service/accountingService')
const { getStoreLocalDate } = require('../utils/businessDate')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const URL = '/accounting/opening-balance'
const TODAY = getStoreLocalDate('Asia/Jakarta')
let store, other, token, otherToken, cashierToken

const as = (t) => ({
  post: (body) => request(app).post(URL).set('Authorization', `Bearer ${t}`).send(body),
  get: (q = '') => request(app).get(`${URL}${q}`).set('Authorization', `Bearer ${t}`),
  cancel: () => request(app).delete(URL).set('Authorization', `Bearer ${t}`)
})
const sheet = async (asOf) => {
  const res = await request(app)
    .get(`/accounting/balance-sheet${asOf ? `?asOf=${asOf}` : ''}`)
    .set('Authorization', `Bearer ${token}`)
  expect(res.status).toBe(200)
  const { data } = res.body
  expect(data.balanced).toBe(true)
  const net = Object.fromEntries([...data.assets, ...data.liabilities, ...data.equity].map((r) => [r.code, Number(r.net)]))
  return { ...data, net }
}
const login = async (name, roleType, at) => {
  const user = await db.user.create({
    userName: `${name}_${Date.now()}`,
    email: `${name}_${Date.now()}@test.com`,
    roleType,
    userType: roleType,
    store: at.id,
    status: 'active'
  })
  return signSessionToken({ id: user.id, userName: user.userName, roleType, store: at.id }, SECRET)
}

const wipe = async (id) => {
  const where = { store: id }
  const entries = await db.journal_entry.findAll({ where, attributes: ['id'], paranoid: false })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where, force: true })
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'OPB_STORE', status: 'active' }))
  other = await db.location.create(await withTestTenant({ name: 'OPB_OTHER', status: 'active' }))
  token = await login('opb', 'admin', store)
  otherToken = await login('opbo', 'admin', other)
  cashierToken = await login('opbc', 'user', store)
})

beforeEach(() => wipe(store.id))

afterAll(async () => {
  for (const { id } of [store, other]) {
    await wipe(id)
    const where = { store: id }
    await db.account.destroy({ where, force: true })
    await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
    await db.user.destroy({ where, force: true })
    await db.location.destroy({ where: { id }, force: true })
  }
})

test('cash, bank, stock and assets minus debts become the capital of the owner', async () => {
  const res = await as(token).post({
    date: '2026-12-01', cash: 500000, bank: '2000000', stock: 1250000, fixedAssets: 3000000, debts: 750000
  })
  expect(res.status).toBe(201)
  expect(res.body.data.sourceType).toBe('opening_balance')
  const { net, totalAssets, totalLiabilities, totalEquity } = await sheet()
  expect(net).toMatchObject({ 1000: 500000, 1400: 2000000, 1200: 1250000, 1300: 3000000, 2000: -750000, 3000: -6000000, RETAINED: 0 })
  expect([totalAssets, totalLiabilities, totalEquity]).toEqual([6750000, 750000, 6000000])
  expect((await sheet('2026-11-30')).totalAssets).toBe(0)
})

test('debts larger than the assets leave a negative capital', async () => {
  await as(token).post({ date: TODAY, cash: 100000, debts: 400000 })
  const { net, totalEquity } = await sheet()
  expect(net[3000]).toBe(300000)
  expect(totalEquity).toBe(-300000)
})

describe('an outlet that already has bookings', () => {
  const cashEntry = async (date, amount, ref) => {
    const cash = await findOrCreateAccount(store.id, '1000')
    const costs = await findOrCreateAccount(store.id, '6000')
    await createJournalEntry({
      store: store.id, date, sourceType: 'expense', referenceId: ref,
      lines: [{ account: costs.id, debit: amount }, { account: cash.id, credit: amount }]
    })
  }

  test('ends the morning with the amount typed in, and later bookings still count', async () => {
    await cashEntry('2026-11-20', 1391620, 1)
    await cashEntry('2026-12-10', 40000, 2)
    const seen = await as(token).get('?date=2026-12-10')
    expect(seen.body.data).toMatchObject({ entry: null, booked: { cash: -1391620, bank: 0, debts: 0 } })

    expect((await as(token).post({ date: '2026-12-10', cash: 500000 })).status).toBe(201)
    const { net } = await sheet()
    expect(net[1000]).toBe(460000)
    // the costs of the outlet stay what they were
    expect(net.RETAINED).toBe(1431620)
  })

  test('an empty field leaves the account alone, 0 brings it to zero', async () => {
    await cashEntry('2026-11-20', 25000, 3)
    await as(token).post({ date: TODAY, cash: '', bank: 70000 })
    expect((await sheet()).net[1000]).toBe(-25000)
    await as(token).cancel()
    await as(token).post({ date: TODAY, cash: 0 })
    expect((await sheet()).net[1000]).toBe(0)
  })
})

test('is recorded once; after cancelling it can be entered again and nothing is left of the first', async () => {
  expect((await as(token).post({ date: '2026-12-01', cash: 5000000 })).status).toBe(201)
  const twice = await as(token).post({ date: '2026-12-01', cash: 500000 })
  expect([twice.status, twice.body.code]).toEqual([409, 'OPENING_BALANCE_EXISTS'])
  expect((await as(token).get()).body.data.entry.lines).toHaveLength(2)

  expect((await as(token).cancel()).status).toBe(200)
  expect((await sheet('2026-12-01')).totalAssets).toBe(0)
  expect((await as(token).get()).body.data.entry).toBeNull()
  expect((await as(token).cancel()).body.code).toBe('OPENING_BALANCE_NOT_FOUND')

  expect((await as(token).post({ date: '2026-12-01', cash: 500000 })).status).toBe(201)
  expect((await sheet()).net[1000]).toBe(500000)
})

test('five saves at once record one', async () => {
  const all = await Promise.all(Array.from({ length: 5 }, () => as(token).post({ date: TODAY, cash: 90000 })))
  expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409])
  expect((await sheet()).net[1000]).toBe(90000)
})

test.each([
  ['no date', { cash: 1 }, 'INVALID_DATE'],
  ['a day that does not exist', { date: '2026-02-30', cash: 1 }, 'INVALID_DATE'],
  ['tomorrow', { date: '2999-01-01', cash: 1 }, 'DATE_IN_FUTURE'],
  ['nothing filled in', { date: TODAY, cash: '' }, 'NOTHING_GIVEN'],
  ['letters', { date: TODAY, cash: 'seratus' }, 'INVALID_AMOUNT'],
  ['a negative amount', { date: TODAY, debts: -5 }, 'INVALID_AMOUNT'],
  ['a list', { date: TODAY, cash: [5] }, 'INVALID_AMOUNT'],
  ['an amount beyond the column', { date: TODAY, cash: 1e15 }, 'INVALID_AMOUNT'],
  ['zero where the books say zero', { date: TODAY, cash: 0 }, 'NOTHING_TO_BOOK']
])('refuses %s', async (_name, body, code) => {
  const res = await as(token).post(body)
  expect([res.status, res.body.code]).toEqual([400, code])
  expect(await db.journal_entry.count({ where: { store: store.id } })).toBe(0)
})

test('another business and a cashier cannot see, record or cancel it', async () => {
  await as(token).post({ date: TODAY, cash: 90000 })
  const foreign = await as(otherToken).get(`?store=${store.id}`)
  expect(foreign.body.data?.entry ?? null).toBeNull()
  await as(otherToken).post({ store: store.id, date: TODAY, cash: 1 })
  expect(await db.journal_entry.count({ where: { store: store.id } })).toBe(1)
  for (const call of [as(cashierToken).get(), as(cashierToken).post({ date: TODAY, cash: 1 }), as(cashierToken).cancel()]) {
    expect((await call).status).toBe(403)
  }
  expect((await sheet()).net[1000]).toBe(90000)
})
