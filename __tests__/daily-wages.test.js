process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// Daily wages used to be typed one by one as expenses. Now the outlet's
// daily-paid employees are listed with their clock-in and paid in one go.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const IDS = { admin: 98281, cook: 98282, helper: 98283, monthly: 98284, kasir: 98285, otherAdmin: 98286, outsider: 98287, owner: 98288 }
const localDay = (offset = 0) =>
  new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })

let store
let other
let token
let kasirToken
let otherToken
let ownerToken

const person = (key, fields) =>
  db.user.create({
    id: IDS[key],
    userName: `${key}_${RUN}`.toLowerCase(),
    email: `${key}-${RUN}@test.com`.toLowerCase(),
    fullName: key,
    userType: 'user',
    roleType: 'user',
    status: 'active',
    ...fields
  })
const tokenFor = (key, roleType, storeId) =>
  signSessionToken({ id: IDS[key], userName: `${key}_${RUN}`.toLowerCase(), roleType, store: storeId }, JWT_SECRET)
const list = (query = '', t = token) =>
  request(app).get(`/expense/daily-wages${query}`).set('Authorization', `Bearer ${t}`)
const pay = (body, t = token) =>
  request(app).post('/expense/daily-wages').set('Authorization', `Bearer ${t}`).send(body)
const wages = (where = {}) => db.expense.findAll({ where: { store: store.id, ...where }, order: [['id', 'ASC']] })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `WAGE_A_${RUN}`, status: 'active' }))
  other = await db.location.create(await withTestTenant({ name: `WAGE_B_${RUN}`, status: 'active' }))
  await person('admin', { userType: 'admin', roleType: 'admin', store: store.id })
  await person('otherAdmin', { userType: 'admin', roleType: 'admin', store: other.id })
  await person('cook', { store: store.id, dailySalary: 100000 })
  await person('helper', { store: store.id, dailySalary: 75000 })
  await person('monthly', { store: store.id, dailySalary: 100000, monthlySalary: 3000000 })
  await person('kasir', { store: store.id, roleType: 'kasir' })
  await person('outsider', { store: other.id, dailySalary: 90000 })
  await person('owner', { userType: 'admin', roleType: 'super_admin', store: store.id })
  ownerToken = await tokenFor('owner', 'super_admin', store.id)
  token = await tokenFor('admin', 'admin', store.id)
  otherToken = await tokenFor('otherAdmin', 'admin', other.id)
  kasirToken = await tokenFor('kasir', 'kasir', store.id)
  await db.attendance.create({ userId: IDS.cook, store: store.id, type: 'check-in', absenAt: new Date(), status: 'valid' })
})

afterAll(async () => {
  const stores = [store.id, other.id]
  const entries = await db.journal_entry.findAll({ where: { store: stores }, attributes: ['id'] })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where: { store: stores }, force: true })
  await db.accounting_outbox.destroy({ where: { store: stores }, force: true })
  await db.account.destroy({ where: { store: stores }, force: true })
  await db.expense.destroy({ where: { store: stores }, force: true })
  await db.expense_category.destroy({ where: { store: stores }, force: true })
  await db.attendance.destroy({ where: { userId: Object.values(IDS) }, force: true })
  await db.user.destroy({ where: { id: Object.values(IDS) }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
})

test('lists only daily-paid employees of the outlet, with who clocked in', async () => {
  const res = await list()
  expect(res.status).toBe(200)
  expect(res.body.data.date).toBe(localDay())
  expect(res.body.data.employees.map((e) => [e.name, e.dailySalary, !!e.clockInAt, e.paidAmount])).toEqual([
    ['cook', 100000, true, null],
    ['helper', 75000, false, null]
  ])
})

test('two clicks at once pay one full day and one half day exactly once', async () => {
  const body = { items: [{ employeeId: IDS.cook, amount: 100000 }, { employeeId: IDS.helper, amount: 37500 }] }
  const results = await Promise.all([pay(body), pay(body)])
  expect(results.map((r) => r.status).sort()).toEqual([200, 201])
  const rows = await wages()
  expect(rows.map((r) => [r.employeeId, r.amount, r.status, r.paymentMethod])).toEqual([
    [IDS.cook, 100000, 'approved', 'cash'],
    [IDS.helper, 37500, 'approved', 'cash']
  ])
  expect((await list()).body.data.employees.map((e) => e.paidAmount)).toEqual([100000, 37500])
  expect(await db.journal_entry.count({ where: { store: store.id, sourceType: 'expense' } })).toBe(2)
})

test('the wages lower the net profit of that day', async () => {
  const res = await request(app)
    .get(`/report/data/daily?startDate=${localDay()}&endDate=${localDay()}`)
    .set('Authorization', `Bearer ${token}`)
  const rows = res.body.data?.rows || res.body.rows || res.body.data
  expect(rows[0]).toMatchObject({ operationalExpense: 137500, netProfit: -137500 })
})

test('yesterday can still be paid and is dated yesterday; tomorrow is refused', async () => {
  const items = [{ employeeId: IDS.cook, amount: 100000 }]
  expect((await pay({ date: localDay(-1), items })).status).toBe(201)
  const [row] = (await wages({ employeeId: IDS.cook })).slice(-1)
  expect(new Date(row.date).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })).toBe(localDay(-1))
  const future = await pay({ date: localDay(1), items })
  expect(future.status).toBe(400)
  expect(future.body.code).toBe('WAGE_DATE_FUTURE')
})

test('an archived expense leaves the daily report, the cash flow and the owner dashboard alike', async () => {
  const today = `startDate=${localDay()}&endDate=${localDay()}`
  const get = (url, t = token) => request(app).get(url).set('Authorization', `Bearer ${t}`)
  const figures = async () => {
    const daily = (await get(`/report/data/daily?${today}`)).body.data
    const flow = await get(`/report/cash-flow?${today}`)
    const dash = (await get(`/pos/dashboard/super-admin?${today}`, ownerToken)).body.data
    return [(daily?.rows || daily)[0].operationalExpense, JSON.stringify(flow.body).includes('137500'), dash.summary.totalExpense]
  }
  expect(await figures()).toEqual([137500, true, 137500])
  await db.expense.update({ isActive: false }, { where: { store: store.id, employeeId: IDS.helper } })
  expect(await figures()).toEqual([100000, false, 100000])
})

test('an archived wage can be paid again', async () => {
  const res = await pay({ items: [{ employeeId: IDS.helper, amount: 75000 }] })
  expect(res.body.data).toMatchObject({ created: 1, total: 75000 })
})

test('someone from another outlet or on a monthly salary is refused, and nothing is written', async () => {
  const before = (await wages()).length
  for (const id of [IDS.outsider, IDS.monthly]) {
    const res = await pay({ items: [{ employeeId: IDS.cook, amount: 1 }, { employeeId: id, amount: 90000 }] })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('WAGE_EMPLOYEE_INVALID')
  }
  expect((await wages()).length).toBe(before)
})

test('a cashier may not see or pay wages; another outlet sees its own people only', async () => {
  expect((await list('', kasirToken)).status).toBe(403)
  expect((await pay({ items: [{ employeeId: IDS.cook, amount: 1 }] }, kasirToken)).status).toBe(403)
  expect((await list('', otherToken)).body.data.employees.map((e) => e.name)).toEqual(['outsider'])
})
