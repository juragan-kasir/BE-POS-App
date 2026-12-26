process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// Meat that went stale used to disappear from the stock without touching the
// profit. Now 1,5 kg at Rp128.000/kg lowers the profit by Rp192.000.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const USER_ID = 98271
const OTHER_ID = 98272
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })

let store
let other
let token
let otherToken
let meat

const auth = (t = token) => ({ Authorization: `Bearer ${t}` })
const discard = (body, id = meat.id) =>
  request(app).put(`/ingredient/adjust-stock/${id}`).set(auth()).send({ type: 'waste', ...body })
const list = (t) => request(app).get(`/ingredient/waste?ingredient=${meat.id}`).set(auth(t))
const cancel = (id, t) => request(app).post(`/ingredient/waste/${id}/cancel`).set(auth(t)).send({})
const stockOf = async (id = meat.id) => Number((await db.ingredient.findByPk(id)).stock)
const daily = async () => {
  const res = await request(app)
    .get(`/report/data/daily?startDate=${today()}&endDate=${today()}`)
    .set(auth())
  expect(res.status).toBe(200)
  const rows = res.body.data?.rows || res.body.rows || res.body.data
  return rows[0] || { netProfit: 0, wasteValue: 0 }
}
const dashboard = async () => {
  const res = await request(app).get('/pos/dashboard/summary?filter=today').set(auth())
  expect(res.status).toBe(200)
  return res.body.data
}
const journals = (historyId) =>
  db.journal_entry.findAll({ where: { store: store.id, sourceType: 'ingredient_waste', referenceId: historyId } })

const makeStore = async (id, name) => {
  const s = await db.location.create(await withTestTenant({ name, status: 'active' }))
  await db.user.create({
    id,
    userName: `${name}_admin`.toLowerCase(),
    email: `${name}@test.com`.toLowerCase(),
    fullName: name,
    roleType: 'admin',
    userType: 'admin',
    store: s.id,
    status: 'active'
  })
  const t = await signSessionToken({ id, userName: `${name}_admin`.toLowerCase(), roleType: 'admin', store: s.id }, JWT_SECRET)
  return [s, t]
}

beforeAll(async () => {
  ;[store, token] = await makeStore(USER_ID, `WASTE_A_${RUN}`)
  ;[other, otherToken] = await makeStore(OTHER_ID, `WASTE_B_${RUN}`)
  meat = await db.ingredient.create({
    name: `Daging ${RUN}`,
    store: store.id,
    unit: 'kg',
    baseUnit: 'gram',
    conversionFactor: 1000,
    stock: 10000,
    minStock: 0,
    costPrice: 128000,
    status: 'active'
  })
})

afterAll(async () => {
  const stores = [store.id, other.id]
  const entries = await db.journal_entry.findAll({ where: { store: stores }, attributes: ['id'] })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where: { store: stores }, force: true })
  await db.accounting_outbox.destroy({ where: { store: stores }, force: true })
  await db.account.destroy({ where: { store: stores }, force: true })
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.ingredient.destroy({ where: { store: stores }, force: true })
  await db.auditLog?.destroy({ where: { userId: [USER_ID, OTHER_ID] }, force: true }).catch(() => {})
  await db.user.destroy({ where: { id: [USER_ID, OTHER_ID] }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

test('1.500 gram discarded: stock, daily report, dashboard and journal agree on Rp192.000', async () => {
  const res = await discard({ quantity: 1500, notes: 'Basi', idempotencyKey: `w1-${RUN}` })
  expect(res.status).toBe(200)
  expect(res.body.data).toMatchObject({ quantityChange: -1500, quantityAfter: 8500, wasteValue: 192000 })
  expect(await stockOf()).toBe(8500)

  expect(await daily()).toMatchObject({ wasteValue: 192000, netProfit: -192000 })
  expect(await dashboard()).toMatchObject({ waste: 192000, netProfit: -192000, totalExpense: 0 })

  const [row] = (await list()).body.data
  expect(row).toMatchObject({ quantity: 1500, unit: 'gram', value: 192000, notes: 'Basi', cancelled: false })
  const [entry] = await journals(row.id)
  const lines = await db.journal_entry_line.findAll({ where: { journalEntry: entry.id }, raw: true })
  const codes = await db.account.findAll({ where: { id: lines.map((l) => l.account) }, raw: true })
  const codeOf = (l) => codes.find((c) => c.id === l.account).code
  expect(lines.map((l) => [codeOf(l), Number(l.debit), Number(l.credit)]).sort()).toEqual([
    ['1200', 0, 192000],
    ['5100', 192000, 0]
  ])
})

test('the same request sent twice discards once', async () => {
  const res = await discard({ quantity: 1500, notes: 'Basi', idempotencyKey: `w1-${RUN}` })
  expect(res.status).toBe(200)
  expect(res.body.data.wasteValue).toBe(192000)
  expect(await stockOf()).toBe(8500)
  const asSubtract = await request(app)
    .put(`/ingredient/adjust-stock/${meat.id}`)
    .set(auth())
    .send({ type: 'subtract', quantity: 1500, idempotencyKey: `w1-${RUN}` })
  expect(asSubtract.status).toBe(409)
})

test('a plain correction does not lower the profit', async () => {
  const before = await daily()
  const res = await request(app)
    .put(`/ingredient/adjust-stock/${meat.id}`)
    .set(auth())
    .send({ type: 'subtract', quantity: 500 })
  expect(res.status).toBe(200)
  expect(res.body.data.wasteValue).toBeNull()
  expect((await daily()).netProfit).toBe(before.netProfit)
})

test('discarding more than the stock is refused and books nothing', async () => {
  const res = await discard({ quantity: 999999 })
  expect(res.status).toBe(409)
  expect((await daily()).wasteValue).toBe(192000)
})

test('another business cannot see or cancel it', async () => {
  const [row] = (await list()).body.data
  expect((await list(otherToken)).body.data).toEqual([])
  expect((await cancel(row.id, otherToken)).status).toBe(404)
})

test('cancelling gives back the exact stock and value, once, even after a price change', async () => {
  const [row] = (await list()).body.data
  await db.ingredient.update({ costPrice: 150000 }, { where: { id: meat.id } })
  const results = await Promise.all([cancel(row.id), cancel(row.id)])
  expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  expect(await stockOf()).toBe(9500)
  expect(await daily()).toMatchObject({ wasteValue: 0, netProfit: 0 })
  const rows = (await list()).body.data
  expect(rows).toHaveLength(1)
  expect(rows[0].cancelled).toBe(true)
})

test('an ingredient without a price is discarded at value 0', async () => {
  const ice = await db.ingredient.create({ name: `Es ${RUN}`, store: store.id, unit: 'kg', baseUnit: 'gram', conversionFactor: 1000, stock: 1000, costPrice: 0, status: 'active' })
  const res = await discard({ quantity: 200 }, ice.id)
  expect(res.status).toBe(200)
  expect(res.body.data.wasteValue).toBe(0)
})
