'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// RV6-6 / BA-04 (BR-LDY-021): a cashier records an expense, but it must land
// as pending and only an owner/admin can approve or pay it. A cashier is
// confined to their own store.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const made = { tenants: [], stores: [], users: [], categories: [] }
const ctx = {}

const setupStore = async (tag) => {
  const tenant = await db.tenant.create({
    code: `rv66-${tag}-${uniq()}`,
    name: `RV66 ${tag}`,
    businessType: 'laundry'
  })
  const store = await db.location.create({
    name: `RV66_${tag}_${uniq()}`,
    status: 'active',
    tenantId: tenant.id
  })
  const category = await db.expense_category.create({
    store: store.id,
    name: `RV66 cat ${tag}`,
    accountCode: '6000',
    status: 'active'
  })
  const admin = await db.user.create({
    userName: `rv66_admin_${tag}_${uniq()}`,
    email: `rv66_admin_${tag}_${uniq()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  const kasir = await db.user.create({
    userName: `rv66_kasir_${tag}_${uniq()}`,
    email: `rv66_kasir_${tag}_${uniq()}@test.com`,
    roleType: 'kasir',
    userType: 'user',
    store: store.id,
    status: 'active'
  })
  made.tenants.push(tenant.id)
  made.stores.push(store.id)
  made.categories.push(category.id)
  made.users.push(admin.id, kasir.id)
  const token = (user) =>
    signSessionToken(
      { id: user.id, userName: user.userName, roleType: user.roleType, store: store.id },
      JWT_SECRET
    )
  return { tenant, store, category, admin, kasir, adminToken: await token(admin), kasirToken: await token(kasir) }
}

const api = (token, method, url, body) => {
  const r = request(app)[method](url).set('Authorization', `Bearer ${token}`)
  return body ? r.send(body) : r
}

beforeAll(async () => {
  ctx.own = await setupStore('own')
  ctx.other = await setupStore('other')
})

afterAll(async () => {
  await db.auditLog.destroy({ where: { store: made.stores }, force: true, __auditMaintenance: true })
  await db.expense.destroy({ where: { store: made.stores }, force: true })
  await db.expense_category.destroy({ where: { id: made.categories }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: made.users } })
  await db.user.destroy({ where: { id: made.users }, force: true })
  await db.location.destroy({ where: { id: made.stores }, force: true })
  await db.tenant.destroy({ where: { id: made.tenants }, force: true })
})

describe('BA-04 cashier records a laundry expense as pending', () => {
  test('kasir add → 201 pending in own store', async () => {
    const c = ctx.own
    const res = await api(c.kasirToken, 'post', '/expense/add', {
      categoryId: c.category.id,
      amount: 25000,
      description: 'Beli deterjen',
      paymentMethod: 'cash'
    })
    expect(res.status).toBe(201)
    expect(res.body.data.status).toBe('pending')
    const row = await db.expense.findByPk(res.body.data.id)
    expect(row.store).toBe(c.store.id)
    expect(row.status).toBe('pending')
    expect(row.createdBy).toBe(c.kasir.id)
  })

  test('kasir add with status approved → stored pending (ignores client status)', async () => {
    const c = ctx.own
    const res = await api(c.kasirToken, 'post', '/expense/add', {
      categoryId: c.category.id,
      amount: 30000,
      description: 'Beli pewangi',
      paymentMethod: 'cash',
      status: 'approved'
    })
    expect(res.status).toBe(201)
    expect(res.body.data.status).toBe('pending')
    const row = await db.expense.findByPk(res.body.data.id)
    expect(row.status).toBe('pending')
  })

  test('kasir add for another store → 403 and nothing is stored', async () => {
    const c = ctx.own
    const other = ctx.other
    const res = await api(c.kasirToken, 'post', '/expense/add', {
      store: other.store.id,
      categoryId: other.category.id,
      amount: 15000,
      description: 'Coba toko lain',
      paymentMethod: 'cash'
    })
    expect(res.status).toBe(403)
    const count = await db.expense.count({ where: { description: 'Coba toko lain' } })
    expect(count).toBe(0)
  })

  test('kasir approve → 403 and expense stays pending', async () => {
    const c = ctx.own
    const created = await api(c.kasirToken, 'post', '/expense/add', {
      categoryId: c.category.id,
      amount: 20000,
      description: 'Beli plastik',
      paymentMethod: 'cash'
    })
    expect(created.status).toBe(201)
    const res = await api(c.kasirToken, 'put', `/expense/approve/${created.body.data.id}`)
    expect(res.status).toBe(403)
    const row = await db.expense.findByPk(created.body.data.id)
    expect(row.status).toBe('pending')
  })
})
