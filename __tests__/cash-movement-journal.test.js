process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// DR-36: money put in or taken out of the drawer also moves in the books, so
// the Cash account follows the drawer. Before this, a drawer movement had no
// journal at all: owner drawings and bank deposits left Cash too high.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
let store, user, token, registerId

const post = (path, body = {}) =>
  request(app).post(path).set('Authorization', `Bearer ${token}`).send(body)
const get = (path) => request(app).get(path).set('Authorization', `Bearer ${token}`)

const move = async (body) => {
  const res = await post(`/cash-register/${registerId}/movement`, body)
  expect(res.status).toBe(201)
  return res.body.data
}

// { '1000': -50000, '3200': 50000 } — debit minus credit per account.
const journalOf = async (movementId) => {
  const entry = await db.journal_entry.findOne({
    where: { store: store.id, sourceType: 'cash_movement', referenceId: movementId }
  })
  if (!entry) return null
  const lines = await db.journal_entry_line.findAll({ where: { journalEntry: entry.id } })
  const accounts = await db.account.findAll({ where: { id: lines.map((l) => l.account) } })
  const code = new Map(accounts.map((a) => [a.id, a.code]))
  return Object.fromEntries(lines.map((l) => [code.get(l.account), Number(l.debit) - Number(l.credit)]))
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'CMJ_STORE', status: 'active' }))
  user = await db.user.create({
    userName: `cmj_${Date.now()}`,
    email: `cmj_${Date.now()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken({ id: user.id, userName: user.userName, roleType: 'admin', store: store.id }, SECRET)
  const open = await post('/cash-register/open', { openingBalance: 100000, shift: 1 })
  registerId = open.body.data.id
})

afterAll(async () => {
  const where = { store: store.id }
  const entries = await db.journal_entry.findAll({ where, attributes: ['id'], paranoid: false })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where, force: true })
  await db.accounting_outbox.destroy({ where, force: true })
  await db.account.destroy({ where, force: true })
  await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
  await db.cashMovement.destroy({ where, force: true })
  await db.cashRegister.destroy({ where, force: true })
  await db.user.destroy({ where, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

describe('drawer movements are booked', () => {
  test.each([
    ['owner_draw', 'cash_out', '3200'],
    ['bank_drop', 'cash_out', '1400'],
    ['bank_drop', 'cash_in', '1400'],
    ['float_topup', 'cash_in', '3000'],
    ['correction', 'cash_out', '6900'],
    ['correction', 'cash_in', '6900'],
    ['other', 'cash_in', '4900'],
    ['other', 'cash_out', '6000']
  ])('%s %s goes against account %s', async (reasonCode, type, code) => {
    const mv = await move({ type, reasonCode, amount: 50000, notes: 'TES' })
    const cash = type === 'cash_in' ? 50000 : -50000
    expect(await journalOf(mv.id)).toEqual({ 1000: cash, [code]: -cash })
  })

  test.each(['petty_cash', 'change_fund'])('%s stays the cash of the business: no journal', async (reasonCode) => {
    const mv = await move({ type: 'cash_out', reasonCode, amount: 10000 })
    expect(await journalOf(mv.id)).toBeNull()
    expect(await db.accounting_outbox.count({ where: { store: store.id, referenceId: mv.id } })).toBe(0)
  })

  test('money waiting for approval is booked only once approved', async () => {
    const mv = await move({ type: 'cash_out', reasonCode: 'owner_draw', amount: 900000 })
    expect(mv.status).toBe('pending_approval')
    expect(await journalOf(mv.id)).toBeNull()
    expect((await post(`/cash-register/movement/${mv.id}/decide`, { decision: 'approve' })).status).toBe(200)
    expect(await journalOf(mv.id)).toEqual({ 1000: -900000, 3200: 900000 })
  })

  test('a rejected movement is never booked', async () => {
    const mv = await move({ type: 'cash_out', reasonCode: 'owner_draw', amount: 900000 })
    await post(`/cash-register/movement/${mv.id}/decide`, { decision: 'reject' })
    expect(await journalOf(mv.id)).toBeNull()
  })

  test('a reversal cancels the movement on the same account', async () => {
    const mv = await move({ type: 'cash_in', reasonCode: 'other', amount: 25000, notes: 'Jual kardus' })
    const res = await post(`/cash-register/movement/${mv.id}/reverse`)
    expect(res.status).toBe(201)
    expect(await journalOf(res.body.data.id)).toEqual({ 1000: -25000, 4900: 25000 })
  })

  test('a correction cannot be reversed itself', async () => {
    const mv = await move({ type: 'cash_out', reasonCode: 'owner_draw', amount: 7000 })
    const undo = await post(`/cash-register/movement/${mv.id}/reverse`)
    const again = await post(`/cash-register/movement/${undo.body.data.id}/reverse`)
    expect(again.status).toBe(409)
    expect((await db.cashMovement.findByPk(undo.body.data.id)).status).toBe('active')
  })

  test('reversing a movement that was never booked books nothing', async () => {
    const old = await db.cashMovement.create({
      store: store.id, cashRegisterId: registerId, type: 'cash_out', reasonCode: 'owner_draw', amount: 5000, status: 'active'
    })
    const res = await post(`/cash-register/movement/${old.id}/reverse`)
    expect(res.status).toBe(201)
    expect(await journalOf(res.body.data.id)).toBeNull()
  })

  test('sending the same movement twice books it once', async () => {
    const body = { type: 'cash_out', reasonCode: 'owner_draw', amount: 7000, idempotencyKey: `cmj-${Date.now()}` }
    const mv = await move(body)
    const again = await post(`/cash-register/${registerId}/movement`, body)
    expect(again.status).toBe(200)
    expect(await db.journal_entry.count({ where: { store: store.id, sourceType: 'cash_movement', referenceId: mv.id } })).toBe(1)
  })
})

test('drawings leave the profit alone, other income raises it, and the balance sheet still balances', async () => {
  const profit = async () => (await get('/accounting/income-statement')).body.data.netIncome
  const start = await profit()
  await move({ type: 'cash_out', reasonCode: 'owner_draw', amount: 40000 })
  await move({ type: 'cash_out', reasonCode: 'bank_drop', amount: 30000 })
  await move({ type: 'cash_in', reasonCode: 'float_topup', amount: 60000 })
  expect(await profit()).toBe(start)
  await move({ type: 'cash_in', reasonCode: 'other', amount: 15000, notes: 'Jual kardus' })
  expect(await profit()).toBe(start + 15000)
  const sheet = (await get('/accounting/balance-sheet')).body.data
  expect(sheet.balanced).toBe(true)
  expect(sheet.totalAssets).not.toBe(0)
  const overview = (await get('/accounting/overview')).body.data
  expect(overview.netIncome).toBe(start + 15000)
  expect(overview.totalEquity).toBe(sheet.totalEquity)
})

test('cash found over in the drawer lowers the expenses instead of adding to them', async () => {
  const read = async () => [
    (await get('/accounting/income-statement')).body.data.netIncome,
    (await get('/accounting/overview')).body.data.netIncome
  ]
  const before = await read()
  await move({ type: 'cash_in', reasonCode: 'correction', amount: 20000 })
  expect(await read()).toEqual(before.map((n) => n + 20000))
})
