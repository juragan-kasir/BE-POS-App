'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// RV6-7 / BA-05: approval threshold is enforced by the server (an admin/kasir
// cannot create an already-approved expense above the store limit), markPaid
// refuses pending expenses above the limit, and a retried markPaid with the
// same Idempotency-Key replays the first payment instead of recording a second.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const made = { tenants: [], stores: [], users: [], categories: [] }
const ctx = {}

const setupStore = async (tag, laundrySettings) => {
  const tenant = await db.tenant.create({
    code: `rv67-${tag}-${uniq()}`,
    name: `RV67 ${tag}`,
    businessType: 'laundry'
  })
  const store = await db.location.create({
    name: `RV67_${tag}_${uniq()}`,
    status: 'active',
    tenantId: tenant.id,
    businessType: 'laundry',
    laundrySettings
  })
  const category = await db.expense_category.create({
    store: store.id,
    name: `RV67 cat ${tag}`,
    accountCode: '6000',
    status: 'active'
  })
  const admin = await db.user.create({
    userName: `rv67_admin_${tag}_${uniq()}`,
    email: `rv67_admin_${tag}_${uniq()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  made.tenants.push(tenant.id)
  made.stores.push(store.id)
  made.categories.push(category.id)
  made.users.push(admin.id)
  const token = signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: admin.roleType, store: store.id },
    JWT_SECRET
  )
  return { tenant, store, category, admin, adminToken: await token }
}

const api = (token, method, url, body, headers = {}) => {
  let r = request(app)[method](url).set('Authorization', `Bearer ${token}`)
  for (const [key, value] of Object.entries(headers)) r = r.set(key, value)
  return body ? r.send(body) : r
}

const createExpense = (c, overrides = {}) =>
  api(c.adminToken, 'post', '/expense/add', {
    categoryId: c.category.id,
    amount: 600000,
    paymentMethod: 'cash',
    description: `RV67 ${uniq()}`,
    ...overrides
  })

const approveExpense = (c, id) => api(c.adminToken, 'put', `/expense/approve/${id}`)

const markPaid = (c, id, body = {}, headers = {}) =>
  api(c.adminToken, 'put', `/expense/mark-paid/${id}`, body, headers)

beforeAll(async () => {
  ctx.default = await setupStore('default')
  ctx.custom = await setupStore('custom', { approvalThreshold: 250000 })
  ctx.noLimit = await setupStore('nolimit')
})

afterAll(async () => {
  const stores = made.stores
  const expenseIds = (
    await db.expense.findAll({
      where: { store: stores },
      attributes: ['id'],
      paranoid: false
    })
  ).map((row) => row.id)

  if (expenseIds.length) {
    await db.expense_payment.destroy({ where: { expenseId: expenseIds }, force: true })
  }
  await db.cashMovement.destroy({ where: { store: stores }, force: true })
  await db.accounting_outbox.destroy({ where: { store: stores }, force: true })
  const journalIds = (
    await db.journal_entry.findAll({
      where: { store: stores },
      attributes: ['id'],
      paranoid: false
    })
  ).map((row) => row.id)
  if (journalIds.length) {
    await db.journal_entry_line.destroy({
      where: { journalEntry: journalIds },
      force: true
    })
    await db.journal_entry.destroy({ where: { id: journalIds }, force: true })
  }
  await db.auditLog.destroy({
    where: { store: stores },
    force: true,
    __auditMaintenance: true
  })
  await db.expense.destroy({ where: { store: stores }, force: true })
  await db.expense_category.destroy({ where: { id: made.categories }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: made.users } })
  await db.account.destroy({ where: { tenantId: made.tenants }, force: true })
  await db.user.destroy({ where: { id: made.users }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: made.tenants }, force: true })
})

describe('BA-05 expense approval threshold + markPaid idempotency', () => {
  test('create above the default threshold with status approved is stored pending', async () => {
    const c = ctx.default
    const res = await createExpense(c, { amount: 500000, status: 'approved' })
    expect(res.status).toBe(201)
    expect(res.body.data.status).toBe('pending')
    const row = await db.expense.findByPk(res.body.data.id)
    expect(row.status).toBe('pending')
  })

  test('create uses the store approvalThreshold from laundry settings', async () => {
    const c = ctx.custom
    const above = await createExpense(c, { amount: 250000, status: 'approved' })
    expect(above.status).toBe(201)
    expect(above.body.data.status).toBe('pending')

    const below = await createExpense(c, { amount: 249999, status: 'approved' })
    expect(below.status).toBe(201)
    expect(below.body.data.status).toBe('approved')
  })

  test('pending expense above threshold cannot be marked paid', async () => {
    const c = ctx.default
    const created = await createExpense(c, { amount: 600000 })
    expect(created.status).toBe(201)
    const res = await markPaid(c, created.body.data.id)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('EXPENSE_NOT_APPROVED')
    const payments = await db.expense_payment.count({
      where: { expenseId: created.body.data.id }
    })
    expect(payments).toBe(0)
  })

  test('pending expense below threshold can be marked paid', async () => {
    const c = ctx.custom
    const created = await createExpense(c, { amount: 100000, status: 'pending' })
    expect(created.status).toBe(201)
    const res = await markPaid(c, created.body.data.id)
    expect(res.status).toBe(200)
    expect(res.body.data.isPaid).toBe(true)
  })

  test('only admin approval moves an above-threshold expense to approved', async () => {
    const c = ctx.default
    const created = await createExpense(c, { amount: 700000, status: 'approved' })
    expect(created.body.data.status).toBe('pending')
    const approve = await approveExpense(c, created.body.data.id)
    expect(approve.status).toBe(200)
    const row = await db.expense.findByPk(created.body.data.id)
    expect(row.status).toBe('approved')
  })

  test('retried markPaid with the same Idempotency-Key replays and records one payment', async () => {
    const c = ctx.default
    const created = await createExpense(c, { amount: 800000, status: 'approved' })
    const id = created.body.data.id
    expect((await approveExpense(c, id)).status).toBe(200)

    const key = `rv67-key-${uniq()}`
    const first = await markPaid(c, id, { paymentMethod: 'cash' }, { 'Idempotency-Key': key })
    expect(first.status).toBe(200)
    expect(first.body.data.isPaid).toBe(true)

    const second = await markPaid(c, id, { paymentMethod: 'cash' }, { 'Idempotency-Key': key })
    expect(second.status).toBe(200)
    expect(second.body.data).toEqual(first.body.data)

    const payments = await db.expense_payment.findAll({ where: { expenseId: id } })
    expect(payments).toHaveLength(1)
    expect(payments[0].idempotencyKey).toBe(key)
  })

  test('body idempotencyKey replays a recurring payment without advancing the due date twice', async () => {
    const c = ctx.default
    const created = await createExpense(c, {
      amount: 900000,
      status: 'approved',
      frequency: 'monthly',
      date: '2026-12-01'
    })
    const id = created.body.data.id
    expect((await approveExpense(c, id)).status).toBe(200)

    const key = `rv67-body-key-${uniq()}`
    const first = await markPaid(c, id, { paymentMethod: 'cash', idempotencyKey: key })
    expect(first.status).toBe(200)
    expect(first.body.data.isPaid).toBe(false)

    const second = await markPaid(c, id, { paymentMethod: 'cash', idempotencyKey: key })
    expect(second.status).toBe(200)
    expect(second.body.data).toEqual(first.body.data)

    const payments = await db.expense_payment.findAll({ where: { expenseId: id } })
    expect(payments).toHaveLength(1)
    expect(payments[0].idempotencyKey).toBe(key)
  })

  test('concurrent markPaid with the same Idempotency-Key records one payment', async () => {
    const c = ctx.default
    const created = await createExpense(c, { amount: 750000, status: 'approved' })
    const id = created.body.data.id
    expect((await approveExpense(c, id)).status).toBe(200)

    const key = `rv67-race-${uniq()}`
    const [first, second] = await Promise.all([
      markPaid(c, id, { paymentMethod: 'cash' }, { 'Idempotency-Key': key }),
      markPaid(c, id, { paymentMethod: 'cash' }, { 'Idempotency-Key': key })
    ])
    expect([first.status, second.status]).toEqual([200, 200])
    expect(first.body.data).toEqual(second.body.data)
    expect(await db.expense_payment.count({ where: { expenseId: id } })).toBe(1)
  })

  test('reusing an Idempotency-Key with a different payment method is a mismatch', async () => {
    const c = ctx.default
    const created = await createExpense(c, { amount: 850000, status: 'approved' })
    const id = created.body.data.id
    expect((await approveExpense(c, id)).status).toBe(200)

    const key = `rv67-mismatch-${uniq()}`
    const first = await markPaid(c, id, { paymentMethod: 'cash' }, { 'Idempotency-Key': key })
    expect(first.status).toBe(200)
    const second = await markPaid(c, id, { paymentMethod: 'bank' }, { 'Idempotency-Key': key })
    expect(second.status).toBe(409)
    expect(second.body.code).toBe('IDEMPOTENCY_MISMATCH')
    expect(await db.expense_payment.count({ where: { expenseId: id } })).toBe(1)
  })
})
