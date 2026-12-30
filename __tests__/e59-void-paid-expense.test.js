'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// E-59 (UAT 2026-12-17): voiding (archiving) an expense that was paid from a
// drawer must put the cash back in that drawer, like mark-unpaid. On UAT the
// Laundry app reloaded, lost the 'paid' state and only called set-active:
// expected cash stayed 80.000 while the drawer held 100.000.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const made = { tenants: [], stores: [], users: [] }
const ctx = {}

const setup = async (businessType) => {
  const tenant = await db.tenant.create({ code: `e59-${businessType}-${uniq()}`, name: `E59 ${businessType}`, businessType })
  const store = await db.location.create({ name: `E59_${businessType}_${uniq()}`, status: 'active', tenantId: tenant.id })
  const admin = await db.user.create({
    userName: `e59_${businessType}_${uniq()}`,
    email: `e59_${businessType}_${uniq()}@test.com`,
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
    expenseNumber: `E59-${uniq()}`,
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

const voidExpense = (c, exp) => api(c, 'put', `/expense/set-active/${exp.id}?store=${c.store.id}`, { isActive: false })

describe('E-59 void of a paid cash expense returns the cash', () => {
  test('paid from the drawer → void → expected cash back to 100.000, movement reversed, expense unpaid + archived', async () => {
    const c = ctx.laundry
    const reg = await openRegister(c)
    const exp = await cashExpense(c)
    expect((await api(c, 'put', `/expense/mark-paid/${exp.id}`, { paymentMethod: 'cash', cashRegisterId: reg.id })).status).toBe(200)
    expect(await expected(c)).toBe(80000)

    const res = await voidExpense(c, exp)
    expect(res.status).toBe(200)
    expect(await expected(c)).toBe(100000)
    const mv = await db.cashMovement.findOne({ where: { cashRegisterId: reg.id, reasonCode: 'petty_cash' } })
    expect(mv.status).toBe('reversed')
    await exp.reload()
    expect(exp.isActive).toBe(false)
    expect(exp.isPaid).toBe(false)

    // voiding twice changes nothing
    expect((await voidExpense(c, exp)).status).toBe(200)
    expect(await expected(c)).toBe(100000)
    await closeRegister(c, reg.id)
  })

  test('void after the paying shift was closed is refused and nothing changes', async () => {
    const c = ctx.laundry
    const reg = await openRegister(c)
    const exp = await cashExpense(c)
    expect((await api(c, 'put', `/expense/mark-paid/${exp.id}`, { paymentMethod: 'cash', cashRegisterId: reg.id })).status).toBe(200)
    await closeRegister(c, reg.id)

    const res = await voidExpense(c, exp)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('CASH_REGISTER_CLOSED')
    await exp.reload()
    expect(exp.isActive).toBe(true)
    expect(exp.isPaid).toBe(true)
  })

  test('void of an unpaid expense only archives it (no drawer change)', async () => {
    const c = ctx.laundry
    const reg = await openRegister(c)
    const exp = await cashExpense(c)
    expect((await voidExpense(c, exp)).status).toBe(200)
    expect(await expected(c)).toBe(100000)
    expect((await exp.reload()).isActive).toBe(false)
    await closeRegister(c, reg.id)
  })
})
