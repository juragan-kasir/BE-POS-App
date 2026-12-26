process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { getStoreLocalDate, getStoreDayBounds } = require('../utils/businessDate')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
// Not the timezone of the server, so a bound built on the server clock fails.
const TZ = 'Asia/Jayapura'
const HOUR = 3600000

let store, category, user, token

const get = async (path, query) => {
  const res = await request(app).get(path).query(query).set('Authorization', `Bearer ${token}`)
  expect(res.status).toBe(200)
  return res.body
}
const spend = (description, amount, date) =>
  db.expense.create({
    store: store.id,
    category: category.id,
    expenseNumber: `DAY-${description}-${Date.now()}`,
    description,
    amount,
    date,
    status: 'approved',
    paymentMethod: 'cash'
  })

beforeAll(async () => {
  store = await db.location.create(
    await withTestTenant({ name: `EXP_DAY_${Date.now()}`, status: 'active', timezone: TZ })
  )
  category = await db.expense_category.create({
    store: store.id,
    name: 'EXP_DAY',
    accountCode: '6000',
    status: 'active'
  })
  user = await db.user.create({
    userName: `exp_day_${Date.now()}`,
    email: `exp_day_${Date.now()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  const { start, end } = getStoreDayBounds(getStoreLocalDate(TZ), TZ)
  await spend('kemarin-malam', 1000, new Date(start.getTime() - HOUR))
  await spend('subuh', 20000, new Date(start.getTime() + 2 * HOUR))
  await spend('tengah-malam', 300000, new Date(end.getTime() - HOUR / 60))
})

test('a day in the expense list is the day of the outlet, from midnight to midnight', async () => {
  const day = getStoreLocalDate(TZ)
  const { data } = await get('/expense/get-all', { store: store.id, startDate: day, endDate: day, limit: 50 })
  expect(data.map((e) => e.description).sort()).toEqual(['subuh', 'tengah-malam'])
})

test('the summary counts the same day, for the filter and for today', async () => {
  const day = getStoreLocalDate(TZ)
  const { data } = await get('/expense/get-summary', { store: store.id, startDate: day, endDate: day })
  expect(Number(data.total)).toBe(320000)
  expect(Number(data.periods.daily)).toBe(320000)
})
