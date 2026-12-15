'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// E-46 (audit 2026-12-15): a cashier token read cost, gross/net profit,
// margin and expenses from /pos/dashboard/summary (and saw them on
// /dashboard-admin). The cashier's own dashboard still needs the sales
// figures and best sellers from the same endpoint.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const PROFIT_FIELDS = ['netSales', 'salesExcludingTax', 'cogs', 'qtyWithoutCost', 'grossProfit', 'netProfit', 'profitMargin', 'totalExpense', 'recentExpenses']

const created = { users: [], tenants: [], stores: [], orders: [] }
let store
const tokens = {}

beforeAll(async () => {
  const tenant = await db.tenant.create({ code: `e46-${uniq()}`, name: 'E46' })
  created.tenants.push(tenant.id)
  store = await db.location.create({ name: `E46_${uniq()}`, status: 'active', tenantId: tenant.id })
  created.stores.push(store.id)
  const o = await db.order.create({
    orderNumber: `E46-${uniq()}`,
    store: store.id,
    status: 'paid',
    paymentStatus: 'paid',
    totalPrice: 25000,
    paymentMethod: 'cash',
    createdAt: new Date(),
    updatedAt: new Date()
  })
  created.orders.push(o.id)
  await db.transaction.create({ order: o.id, typePayment: 'CASH', amount: 25000, paymentMethodName: 'Cash' })

  for (const [key, roleType, userType] of [['kasir', 'kasir', 'user'], ['admin', 'admin', 'admin']]) {
    const u = await db.user.create({
      userName: `e46_${key}_${uniq()}`,
      email: `e46_${key}_${uniq()}@test.com`,
      roleType,
      userType,
      store: store.id,
      status: 'active'
    })
    created.users.push(u.id)
    tokens[key] = await signSessionToken({ id: u.id, userName: u.userName, roleType, store: store.id }, JWT_SECRET)
  }
})

afterAll(async () => {
  await db.transaction.destroy({ where: { order: created.orders }, force: true })
  await db.order.destroy({ where: { id: created.orders }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where: { id: created.stores }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
})

const summary = (token) =>
  request(app).get('/pos/dashboard/summary').set('Authorization', `Bearer ${token}`).query({ filter: 'daily' })

describe('E-46: profit figures only for owner/admin', () => {
  test('cashier: sales and best sellers yes, cost/profit/expenses no', async () => {
    const res = await summary(tokens.kasir)
    expect(res.status).toBe(200)
    expect(res.body.data.totalSales).toBe(25000)
    expect(Array.isArray(res.body.data.bestSellers)).toBe(true)
    for (const key of PROFIT_FIELDS) expect(res.body.data).not.toHaveProperty(key)
  })

  test('admin still gets every figure', async () => {
    const res = await summary(tokens.admin)
    expect(res.status).toBe(200)
    expect(res.body.data.totalSales).toBe(25000)
    for (const key of PROFIT_FIELDS) expect(res.body.data).toHaveProperty(key)
  })
})
