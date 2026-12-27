process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// Payday once a week: seven days at a glance, one save, one wage per worked
// day so each day keeps its own cost and no day is paid twice.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const IDS = { admin: 98481, cook: 98482, helper: 98483, monthly: 98484, kasir: 98485, otherAdmin: 98486, outsider: 98487 }
const localDay = (offset = 0) =>
  new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })

let store
let other
let token
let kasirToken
let otherToken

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
  request(app).get(`/expense/weekly-wages${query}`).set('Authorization', `Bearer ${t}`)
const pay = (body, t = token) =>
  request(app).post('/expense/daily-wages').set('Authorization', `Bearer ${t}`).send(body)
const payWeek = (body, t = token) =>
  request(app).post('/expense/weekly-wages').set('Authorization', `Bearer ${t}`).send(body)
const wages = (where = {}) => db.expense.findAll({ where: { store: store.id, ...where }, order: [['id', 'ASC']] })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `WEEK_A_${RUN}`, status: 'active' }))
  other = await db.location.create(await withTestTenant({ name: `WEEK_B_${RUN}`, status: 'active' }))
  await person('admin', { userType: 'admin', roleType: 'admin', store: store.id })
  await person('otherAdmin', { userType: 'admin', roleType: 'admin', store: other.id })
  await person('cook', { store: store.id, dailySalary: 100000 })
  await person('helper', { store: store.id, dailySalary: 75000 })
  await person('monthly', { store: store.id, dailySalary: 100000, monthlySalary: 3000000 })
  await person('kasir', { store: store.id, roleType: 'kasir' })
  await person('outsider', { store: other.id, dailySalary: 90000 })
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

test('shows seven days up to payday with clock-ins and days already paid', async () => {
  expect((await pay({ date: localDay(-2), items: [{ employeeId: IDS.cook, amount: 100000 }] })).status).toBe(201)
  const { status, body } = await list()
  expect(status).toBe(200)
  expect([body.data.from, body.data.to, body.data.days.length]).toEqual([localDay(-6), localDay(), 7])
  expect(body.data.employees.map((e) => e.name)).toEqual(['cook', 'helper'])
  const cook = body.data.employees[0]
  expect(cook.days[6]).toMatchObject({ date: localDay(), clockInAt: expect.any(String), paidAmount: null })
  expect(cook.days[4]).toMatchObject({ date: localDay(-2), clockInAt: null, paidAmount: 100000 })
})

test('a week is stored per worked day and adds up to the amount paid', async () => {
  const dates = [localDay(-3), localDay(-1), localDay()]
  const res = await payWeek({ items: [{ employeeId: IDS.cook, dates, amount: 310000 }, { employeeId: IDS.helper, dates: [localDay()], amount: 75000 }] })
  expect(res.status).toBe(201)
  expect(res.body.data).toMatchObject({ created: 4, total: 385000 })
  const rows = (await wages({ employeeId: IDS.cook })).slice(1)
  expect(rows.map((r) => [new Date(r.date).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }), r.amount])).toEqual([
    [localDay(-3), 103334], [localDay(-1), 103333], [localDay(), 103333]
  ])
  expect(await db.journal_entry.count({ where: { store: store.id, sourceType: 'expense' } })).toBe(5)
})

test('a day already paid by the day refuses the whole week, and the other way round', async () => {
  const before = (await wages()).length
  const res = await payWeek({ items: [{ employeeId: IDS.cook, dates: [localDay(-5), localDay(-2)], amount: 200000 }] })
  expect([res.status, res.body.code]).toEqual([409, 'WAGE_DAY_ALREADY_PAID'])
  expect((await pay({ items: [{ employeeId: IDS.cook, amount: 100000 }] })).body.data).toMatchObject({ created: 0, skipped: 1 })
  expect((await wages()).length).toBe(before)
})

test('two clicks at once pay the week exactly once', async () => {
  const body = { items: [{ employeeId: IDS.helper, dates: [localDay(-5), localDay(-4)], amount: 150000 }] }
  const results = await Promise.all([payWeek(body), payWeek(body)])
  expect(results.map((r) => r.status).sort()).toEqual([201, 409])
  expect((await wages({ employeeId: IDS.helper })).map((r) => r.amount)).toEqual([75000, 75000, 75000])
})

test('days outside the week, other people and cashiers are refused', async () => {
  const item = { employeeId: IDS.cook, dates: [localDay(-7)], amount: 100000 }
  expect((await payWeek({ items: [item] })).body.code).toBe('WAGE_DATE_OUTSIDE_WEEK')
  expect((await payWeek({ date: localDay(1), items: [{ ...item, dates: [localDay()] }] })).body.code).toBe('WAGE_DATE_FUTURE')
  for (const employeeId of [IDS.outsider, IDS.monthly]) {
    expect((await payWeek({ items: [{ employeeId, dates: [localDay()], amount: 1000 }] })).body.code).toBe('WAGE_EMPLOYEE_INVALID')
  }
  expect((await list('', kasirToken)).status).toBe(403)
  expect((await payWeek({ items: [item] }, kasirToken)).status).toBe(403)
  expect((await list('', otherToken)).body.data.employees.map((e) => e.name)).toEqual(['outsider'])
})
