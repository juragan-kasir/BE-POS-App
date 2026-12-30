process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BR-FIN-012, BR-FIN-016, BR-FIN-019…021: what the outlet owns for years, what
// it borrowed, and the page that adds it all up.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { getStoreLocalDate } = require('../utils/businessDate')
const { addMonths } = require('../api/service/fixedAssetService')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const TODAY = getStoreLocalDate('Asia/Jakarta')
const dayBefore = (date) => new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)
const TOMORROW = new Date(Date.parse(`${TODAY}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
// The 10th, so that "n months ago" never lands on a shorter month.
const ago = (n) => addMonths(`${TODAY.slice(0, 7)}-10`, -n)
const passed = (date) => {
  let n = 0
  while (addMonths(date, n + 1) <= TODAY) n += 1
  return n
}
const stores = []
let store, token, n = 0

const send = (method, path, body, t = token) =>
  request(app)[method](`/accounting${path}`).set('Authorization', `Bearer ${t}`).send(body)
const key = () => `assets-loans-${++n}`
const ok = (res, status = 201) => {
  expect([res.status, res.body]).toEqual([status, expect.objectContaining({ success: true })])
  return res.body.data
}
const refused = (res, status, code) => expect([res.status, res.body.code]).toEqual([status, code])
const addAsset = (body, t) =>
  send('post', '/assets', { name: 'Kulkas', price: 3000000, lifeMonths: 60, date: TODAY, paidFrom: 'bank', idempotencyKey: key(), ...body }, t)
const addLoan = (body, t) =>
  send('post', '/loans', { lender: 'Koperasi', amount: 5000000, date: TODAY, receivedTo: 'bank', idempotencyKey: key(), ...body }, t)
const payLoan = (id, body, t) =>
  send('post', `/loans/${id}/payments`, { principal: 0, interest: 0, date: TODAY, paidFrom: 'bank', idempotencyKey: key(), ...body }, t)
const page = async () => ok(await send('get', '/wealth'), 200)
/** Net per account code, debit above zero; profit apart. */
const books = async (asOf = TODAY) => {
  const { body } = await send('get', `/balance-sheet?asOf=${asOf}`)
  expect(body.data.balanced).toBe(true)
  const rows = [...body.data.assets, ...body.data.liabilities, ...body.data.equity]
  return Object.fromEntries(rows.filter((r) => Number(r.net)).map((r) => [r.code, Number(r.net)]))
}
const login = async (roleType, at) => {
  const name = `asl_${roleType}_${at.id}_${++n}`
  const user = await db.user.create({
    userName: name, email: `${name}@test.com`, fullName: name, roleType, userType: roleType, store: at.id, status: 'active'
  })
  return signSessionToken({ id: user.id, userName: name, roleType, store: at.id }, SECRET)
}

beforeEach(async () => {
  store = await db.location.create(await withTestTenant({ name: `ASL_${++n}`, status: 'active' }))
  stores.push(store.id)
  token = await login('admin', store)
})

afterAll(async () => {
  const where = { store: stores }
  const entries = await db.journal_entry.findAll({ where, attributes: ['id'], paranoid: false })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where, force: true })
  await db.loan_payment.destroy({ where })
  await db.loan.destroy({ where })
  await db.fixed_asset.destroy({ where })
  await db.account.destroy({ where, force: true })
  await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
  await db.user.destroy({ where, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

describe('fixed assets', () => {
  test('addMonths keeps the day, or takes the last day of a shorter month', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonths('2026-01-31', 2)).toBe('2026-03-31')
    expect(addMonths('2027-11-30', 3)).toBe('2028-02-29')
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15')
  })

  test('buying one is not an expense; every month that passed is', async () => {
    const date = ago(3)
    const months = passed(date)
    ok(await addAsset({ date }))
    expect(await books(date)).toEqual({ 1300: 3000000, 1400: -3000000 })
    expect(await books(dayBefore(addMonths(date, 1)))).toEqual({ 1300: 3000000, 1400: -3000000 })
    expect(await books(addMonths(date, 1))).toEqual({ 1300: 3000000, 1390: -50000, 1400: -3000000, RETAINED: 50000 })
    expect(await books()).toMatchObject({ 1390: -50000 * months, RETAINED: 50000 * months })
    const { assets } = await page()
    expect(assets).toEqual([
      expect.objectContaining({ monthly: 50000, monthsBooked: months, worn: 50000 * months, value: 3000000 - 50000 * months })
    ])
  })

  test('reading the reports again, also at the same moment, books no month twice', async () => {
    const date = ago(4)
    ok(await addAsset({ date }))
    // as if these months had passed since the last visit
    const entries = await db.journal_entry.findAll({ where: { store: store.id, sourceType: 'asset_depreciation' } })
    await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
    await db.journal_entry.destroy({ where: { id: entries.map((e) => e.id) }, force: true })
    await db.fixed_asset.update({ monthsBooked: 0 }, { where: { store: store.id } })
    const reads = await Promise.all(
      ['/balance-sheet', '/income-statement', '/wealth', '/overview', '/trial-balance', '/journals'].map((p) => send('get', p))
    )
    expect(reads.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200])
    expect(await books()).toMatchObject({ 1390: -50000 * passed(date) })
  })

  test('the price is written off to the last rupiah and then stops', async () => {
    ok(await addAsset({ price: 100, lifeMonths: 3, date: ago(40) }))
    ok(await addAsset({ price: 1000000, lifeMonths: 30, date: ago(40) }))
    expect(await books()).toMatchObject({ 1300: 1000100, 1390: -1000100, RETAINED: 1000100 })
    expect((await page()).assets.map((a) => a.value)).toEqual([0, 0])
  })

  test('land has no life and keeps its price; the owner may have paid it', async () => {
    ok(await addAsset({ name: 'Tanah', lifeMonths: null, date: ago(5), paidFrom: 'owner' }))
    expect(await books()).toEqual({ 1300: 3000000, 3000: -3000000 })
  })

  test('sold above its worth is other income, below it a loss', async () => {
    const date = ago(2)
    const worn = 50000 * passed(date)
    const first = ok(await addAsset({ date }))
    const second = ok(await addAsset({ date }))
    ok(await send('post', `/assets/${first.id}/dispose`, { date: TODAY, proceeds: 3500000, proceedsTo: 'cash' }), 200)
    ok(await send('post', `/assets/${second.id}/dispose`, { date: TODAY, proceeds: 0 }), 200)
    const { body } = await send('get', '/income-statement')
    const line = (code) => [...body.data.revenues, ...body.data.expenses].find((r) => r.code === code)?.value
    expect([line('4900'), line('6500'), line('6400')]).toEqual([500000 + worn, 3000000 - worn, 2 * worn])
    expect(await books()).toMatchObject({ 1000: 3500000, 1400: -6000000 })
    expect((await books())[1300]).toBeUndefined()
    expect((await books())[1390]).toBeUndefined()
    refused(await send('post', `/assets/${first.id}/dispose`, { date: TODAY, proceeds: 0 }), 409, 'ALREADY_DISPOSED')
  })

  test('undoing a sale brings the asset back, and it can be sold again', async () => {
    const { id } = ok(await addAsset({ date: ago(2) }))
    const before = await books()
    for (const proceeds of [1000000, 2000000]) {
      ok(await send('post', `/assets/${id}/dispose`, { date: TODAY, proceeds, proceedsTo: 'bank' }), 200)
      expect((await books())[1400]).toBe(-3000000 + proceeds)
      expect(ok(await send('delete', `/assets/${id}`), 200).status).toBe('active')
      expect(await books()).toEqual(before)
    }
    expect(ok(await send('delete', `/assets/${id}`), 200).status).toBe('cancelled')
    expect(await books()).toEqual({})
    expect((await page()).assets).toEqual([])
    refused(await send('delete', `/assets/${id}`), 404, 'NOT_FOUND')
  })

  test('a sale cannot be dated before months that are already booked', async () => {
    const date = ago(3)
    const { id } = ok(await addAsset({ date }))
    refused(await send('post', `/assets/${id}/dispose`, { date: addMonths(date, 1), proceeds: 0 }), 400, 'BEFORE_DEPRECIATION')
  })

  test('assets of the opening balance are listed without counting them twice', async () => {
    const date = ago(1)
    refused(await addAsset({ date, paidFrom: 'opening' }), 409, 'NOT_IN_OPENING_BALANCE')
    ok(await send('post', '/opening-balance', { date, cash: 1000000, fixedAssets: 4000000 }))
    refused(await addAsset({ date: TODAY > date ? TODAY : date, paidFrom: 'opening' }), 400, 'OPENING_DATE')
    // both ask for the same rest
    const both = await Promise.all([addAsset({ date, paidFrom: 'opening' }), addAsset({ date, paidFrom: 'opening' })])
    expect(both.map((r) => r.status).sort()).toEqual([201, 422])
    expect((await books())[1300]).toBe(4000000)
    refused(await send('delete', '/opening-balance'), 409, 'OPENING_BALANCE_HAS_ASSETS')
    ok(await send('delete', `/assets/${both.find((r) => r.status === 201).body.data.id}`), 200)
    ok(await send('delete', '/opening-balance'), 200)
    expect(await books()).toEqual({})
  })

  test('an opening balance made later sees what the assets are worth, not their price', async () => {
    const date = ago(4)
    ok(await addAsset({ date }))
    const worth = 3000000 - 50000 * passed(date)
    const day = TODAY
    const { booked } = ok(await send('get', `/opening-balance?date=${day}`), 200)
    const last = addMonths(date, passed(date))
    expect(booked.fixedAssets).toBe(last < day ? worth : worth + 50000)
  })

  test.each([
    [{ price: 0 }, 'INVALID_AMOUNT'],
    [{ price: 10.5 }, 'INVALID_AMOUNT'],
    [{ price: true }, 'INVALID_AMOUNT'],
    [{ lifeMonths: 241 }, 'INVALID_LIFE'],
    [{ lifeMonths: 0 }, 'INVALID_AMOUNT'],
    [{ name: ' ' }, 'REQUIRED'],
    [{ name: 'x'.repeat(101) }, 'TOO_LONG'],
    [{ paidFrom: 'constructor' }, 'INVALID_CHOICE'],
    [{ date: TOMORROW }, 'DATE_IN_FUTURE'],
    [{ idempotencyKey: 'x' }, 'IDEMPOTENCY_KEY_REQUIRED']
  ])('refuses %j', async (body, code) => refused(await addAsset(body), 400, code))
})

describe('loans', () => {
  test('borrowing is no income, paying back no expense: only the interest is', async () => {
    const { id } = ok(await addLoan({ date: ago(2) }))
    expect(await books()).toEqual({ 1400: 5000000, 2300: -5000000 })
    ok(await payLoan(id, { principal: 1000000, interest: 75000, paidFrom: 'cash' }))
    expect(await books()).toEqual({ 1000: -1075000, 1400: 5000000, 2300: -4000000, RETAINED: 75000 })
    const { loans } = await page()
    expect(loans).toEqual([expect.objectContaining({ amount: 5000000, outstanding: 4000000, interestPaid: 75000 })])
    expect(loans[0].payments).toHaveLength(1)
  })

  test('a debt from before the books lowers the capital and brings no money', async () => {
    ok(await addLoan({ receivedTo: 'before' }))
    expect(await books()).toEqual({ 2300: -5000000, 3000: 5000000 })
  })

  test('two payments at once cannot pay more than is owed', async () => {
    const { id } = ok(await addLoan())
    const both = await Promise.all([payLoan(id, { principal: 3000000 }), payLoan(id, { principal: 3000000 })])
    expect(both.map((r) => r.status).sort()).toEqual([201, 422])
    expect((await books())[2300]).toBe(-2000000)
    ok(await payLoan(id, { principal: 2000000 }))
    expect((await page()).loans[0].outstanding).toBe(0)
    refused(await payLoan(id, { principal: 1 }), 422, 'MORE_THAN_OWED')
  })

  test('cancelling: the payments first, then the loan', async () => {
    const { id } = ok(await addLoan())
    const payment = ok(await payLoan(id, { principal: 500000, interest: 5000 }))
    refused(await send('delete', `/loans/${id}`), 409, 'LOAN_HAS_PAYMENTS')
    ok(await send('delete', `/loan-payments/${payment.id}`), 200)
    expect(await books()).toEqual({ 1400: 5000000, 2300: -5000000 })
    refused(await send('delete', `/loan-payments/${payment.id}`), 404, 'NOT_FOUND')
    ok(await send('delete', `/loans/${id}`), 200)
    expect(await books()).toEqual({})
    refused(await payLoan(id, { principal: 1 }), 404, 'NOT_FOUND')
  })

  test('refuses what makes no sense', async () => {
    refused(await addLoan({ amount: -1 }), 400, 'INVALID_AMOUNT')
    refused(await addLoan({ lender: '' }), 400, 'REQUIRED')
    refused(await addLoan({ dueDate: '2026-02-31' }), 400, 'INVALID_DUE_DATE')
    refused(await addLoan({ dueDate: dayBefore(TODAY) }), 400, 'INVALID_DUE_DATE')
    const { id } = ok(await addLoan())
    refused(await payLoan(id, {}), 400, 'INVALID_AMOUNT')
    refused(await payLoan(id, { principal: 1, date: dayBefore(TODAY) }), 400, 'BEFORE_LOAN')
    refused(await payLoan(id, { principal: 1, paidFrom: 'drawer' }), 400, 'INVALID_CHOICE')
  })
})

describe('both', () => {
  test('the same form sent twice is saved once, also at the same moment', async () => {
    const asset = { idempotencyKey: key() }
    const loan = { idempotencyKey: key() }
    const statuses = async (send2) => (await Promise.all([send2(), send2()])).map((r) => r.status).sort()
    expect(await statuses(() => addAsset(asset))).toEqual([200, 201])
    expect(await statuses(() => addLoan(loan))).toEqual([200, 201])
    const { assets, loans } = await page()
    expect([assets.length, loans.length]).toEqual([1, 1])
    const payment = { principal: 1000, idempotencyKey: key() }
    expect(await statuses(() => payLoan(loans[0].id, payment))).toEqual([200, 201])
    refused(await addAsset({ ...asset, price: 1 }), 409, 'IDEMPOTENCY_KEY_REUSED')
    refused(await addLoan({ ...loan, amount: 1 }), 409, 'IDEMPOTENCY_KEY_REUSED')
    expect(await books()).toEqual({ 1300: 3000000, 1400: 1999000, 2300: -4999000 })
  })

  test('nothing may be dated before the opening balance, which already holds it', async () => {
    const date = ago(1)
    ok(await send('post', '/opening-balance', { date, cash: 1000 }))
    refused(await addAsset({ date: dayBefore(date) }), 400, 'BEFORE_OPENING_BALANCE')
    refused(await addLoan({ date: dayBefore(date) }), 400, 'BEFORE_OPENING_BALANCE')
  })

  test('the page adds up what the outlet has and owes', async () => {
    const date = ago(1)
    ok(await send('post', '/opening-balance', { date, cash: 1000000, stock: 2000000, debts: 700000 }))
    ok(await addLoan({ date }))
    ok(await addAsset({ date }))
    const data = await page()
    const worth = 3000000 - 50000 * passed(date)
    const amounts = (rows) => Object.fromEntries(rows.map((r) => [r.code, r.amount]))
    expect(amounts(data.has)).toEqual({ 1000: 1000000, 1200: 2000000, 1300: worth, 1400: 2000000 })
    expect(amounts(data.owes)).toEqual({ 2000: 700000, 2300: 5000000 })
    expect([data.totalHas, data.totalOwes, data.net]).toEqual([5000000 + worth, 5700000, worth - 700000])
    expect(data.opening).toEqual({ date })
  })

  test('another business sees and touches nothing; a cashier is refused', async () => {
    const asset = ok(await addAsset())
    const loan = ok(await addLoan())
    const payment = ok(await payLoan(loan.id, { principal: 1000 }))
    const other = await db.location.create(await withTestTenant({ name: `ASL_O_${++n}`, status: 'active' }))
    stores.push(other.id)
    const stranger = await login('admin', other)
    const theirs = ok(await send('get', '/wealth', undefined, stranger), 200)
    expect([theirs.assets, theirs.loans, theirs.has]).toEqual([[], [], []])
    for (const res of [
      await send('delete', `/assets/${asset.id}`, undefined, stranger),
      await send('post', `/assets/${asset.id}/dispose`, { date: TODAY, proceeds: 0 }, stranger),
      await payLoan(loan.id, { principal: 1 }, stranger),
      await send('delete', `/loans/${loan.id}`, undefined, stranger),
      await send('delete', `/loan-payments/${payment.id}`, undefined, stranger)
    ]) refused(res, 404, 'NOT_FOUND')
    const cashier = await login('user', store)
    expect((await send('get', '/wealth', undefined, cashier)).status).toBe(403)
    expect((await addAsset({}, cashier)).status).toBe(403)
    expect((await addLoan({}, cashier)).status).toBe(403)
  })
})
