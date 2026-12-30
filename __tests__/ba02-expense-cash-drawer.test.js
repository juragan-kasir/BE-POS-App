'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BA-02 (audit 2026-12-15, BR-LDY-024): a laundry pays an expense from the
// drawer when it pays it. Expected cash must drop then (and come back when
// the payment is voided), not when the expense was created. F&B keeps
// BR-CASH-004 (approved cash expenses created during the session).
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const made = { tenants: [], stores: [], users: [] }
const ctx = {}

const setup = async (businessType) => {
  const tenant = await db.tenant.create({ code: `ba02-${businessType}-${uniq()}`, name: `BA02 ${businessType}`, businessType })
  const store = await db.location.create({ name: `BA02_${businessType}_${uniq()}`, status: 'active', tenantId: tenant.id })
  const admin = await db.user.create({
    userName: `ba02_${businessType}_${uniq()}`,
    email: `ba02_${businessType}_${uniq()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  made.tenants.push(tenant.id)
  made.stores.push(store.id)
  made.users.push(admin.id)
  const token = await signSessionToken({ id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id }, JWT_SECRET)
  return { tenant, store, token }
}

const api = (c, method, url, body) => {
  const r = request(app)[method](url).set('Authorization', `Bearer ${c.token}`)
  return body ? r.send(body) : r
}
const openRegister = async (c) => (await api(c, 'post', '/cash-register/open', { openingBalance: 100000, shift: 1, store: c.store.id })).body.data
const expected = async (c) => (await api(c, 'get', `/cash-register/current?store=${c.store.id}`)).body.data.expectedCash
const closeRegister = (c, id) => api(c, 'put', `/cash-register/close/${id}`, { closingBalance: 100000 })
const cashExpense = (c, amount = 20000) =>
  db.expense.create({
    expenseNumber: `BA02-${uniq()}`,
    store: c.store.id,
    tenantId: c.tenant.id,
    amount,
    date: new Date(),
    description: 'Beli deterjen',
    paymentMethod: 'cash',
    status: 'approved'
  })

beforeAll(async () => {
  ctx.laundry = await setup('laundry')
  ctx.fnb = await setup('fnb')
})

afterAll(async () => {
  const stores = made.stores
  const expenses = (await db.expense.findAll({ where: { store: stores }, attributes: ['id'] })).map((e) => e.id)
  await db.cashMovement.destroy({ where: { store: stores }, force: true })
  await db.expense_payment.destroy({ where: { expenseId: expenses }, force: true })
  await db.expense.destroy({ where: { id: expenses }, force: true })
  await db.cashRegister.destroy({ where: { store: stores }, force: true })
  await db.auditLog.destroy({ where: { store: stores }, force: true, __auditMaintenance: true })
  await db.authorizationContextSession.destroy({ where: { userId: made.users } })
  await db.user.destroy({ where: { id: made.users }, force: true })
  const entries = await db.journal_entry.findAll({ where: { store: stores }, attributes: ['id'], paranoid: false })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where: { store: stores }, force: true })
  await db.accounting_outbox.destroy({ where: { store: stores }, force: true })
  await db.account.destroy({ where: { store: stores }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: made.tenants }, force: true })
})

describe('BA-02 laundry: cash expense leaves the drawer when paid', () => {
  test('approved but unpaid → expected cash unchanged; paid from the drawer → −20.000; double pay refused; unpaid → back', async () => {
    const c = ctx.laundry
    const reg = await openRegister(c)
    const exp = await cashExpense(c)
    expect(await expected(c)).toBe(100000)

    const paid = await api(c, 'put', `/expense/mark-paid/${exp.id}`, { paymentMethod: 'cash', cashRegisterId: reg.id })
    expect(paid.status).toBe(200)
    expect(await expected(c)).toBe(80000)
    const mv = await db.cashMovement.findOne({ where: { cashRegisterId: reg.id, reasonCode: 'petty_cash' } })
    expect(mv).toBeTruthy()
    expect(mv.type).toBe('cash_out')
    expect(mv.status).toBe('active')

    const again = await api(c, 'put', `/expense/mark-paid/${exp.id}`, { paymentMethod: 'cash', cashRegisterId: reg.id })
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('EXPENSE_ALREADY_PAID')
    expect(await expected(c)).toBe(80000)

    const unpaid = await api(c, 'put', `/expense/mark-unpaid/${exp.id}`)
    expect(unpaid.status).toBe(200)
    expect(await expected(c)).toBe(100000)
    expect((await mv.reload()).status).toBe('reversed')

    await closeRegister(c, reg.id)
  })

  test('paying from a closed shift is refused and nothing is written', async () => {
    const c = ctx.laundry
    const reg = await openRegister(c)
    await closeRegister(c, reg.id)
    const exp = await cashExpense(c)
    const res = await api(c, 'put', `/expense/mark-paid/${exp.id}`, { paymentMethod: 'cash', cashRegisterId: reg.id })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('CASH_REGISTER_CLOSED')
    expect(await db.expense_payment.count({ where: { expenseId: exp.id } })).toBe(0)
    expect((await exp.reload()).isPaid).toBeFalsy()
  })

  test('a non-cash payment cannot name a drawer', async () => {
    const c = ctx.laundry
    const reg = await openRegister(c)
    const exp = await cashExpense(c)
    const res = await api(c, 'put', `/expense/mark-paid/${exp.id}`, { paymentMethod: 'bank', cashRegisterId: reg.id })
    expect(res.status).toBe(422)
    expect(await expected(c)).toBe(100000)
    await closeRegister(c, reg.id)
  })
})

describe('BA-02 F&B unchanged (BR-CASH-004)', () => {
  test('approved cash expense created during the session still reduces expected cash', async () => {
    const c = ctx.fnb
    const reg = await openRegister(c)
    await cashExpense(c)
    expect(await expected(c)).toBe(80000)
    await closeRegister(c, reg.id)
  })
})
