process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// A store that closes after midnight takes reservations like 23:00-01:00.
// The free-table list compared bare clock times, so those never clashed, and
// a 23:00 start asked the database for "25:00".
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const SUFFIX = Date.now()

let store
let user
let token
let table

const isFree = async (query) => {
  const res = await request(app)
    .get('/reservation/available-tables/list')
    .query({ store: store.id, ...query })
    .set('Authorization', `Bearer ${token}`)
  expect(res.status).toBe(200)
  return res.body.data.some((row) => row.id === table.id)
}

const reserve = (reservationDate, startTime, endTime = null) =>
  db.reservation.create({
    store: store.id,
    tableId: table.id,
    customerName: 'Budi',
    reservationDate,
    startTime,
    endTime,
    status: 'pending'
  })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `RSV_${SUFFIX}` }))
  user = await db.user.create({
    userName: `rsv_${SUFFIX}`,
    roleType: 'admin',
    store: store.id,
    password: 'x'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  table = await db.table.create({ store: store.id, name: `T${SUFFIX}`, status: 'available' })
})

afterEach(() => db.reservation.destroy({ where: { store: store.id }, force: true }))

afterAll(async () => {
  await db.table.destroy({ where: { id: table?.id ?? 0 }, force: true })
  await db.user.destroy({ where: { id: user.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

test('a reservation past midnight holds its table on both dates', async () => {
  await reserve('2027-03-05', '23:00', '01:00')
  expect(await isFree({ date: '2027-03-05', startTime: '23:30', endTime: '00:30' })).toBe(false)
  expect(await isFree({ date: '2027-03-05', startTime: '22:00', endTime: '23:30' })).toBe(false)
  expect(await isFree({ date: '2027-03-06', startTime: '00:30', endTime: '02:00' })).toBe(false)
  expect(await isFree({ date: '2027-03-06', startTime: '01:00', endTime: '02:00' })).toBe(true)
  expect(await isFree({ date: '2027-03-05', startTime: '01:00', endTime: '02:00' })).toBe(true)
  expect(await isFree({ date: '2027-03-05', startTime: '21:00', endTime: '23:00' })).toBe(true)
})

test('a late start without an end time is answered, not an error', async () => {
  await reserve('2027-03-06', '00:30', '02:00')
  expect(await isFree({ date: '2027-03-05', startTime: '23:00' })).toBe(false)
  expect(await isFree({ date: '2027-03-05', startTime: '22:00' })).toBe(true)
})

test('a reservation without an end time holds its table for two hours', async () => {
  await reserve('2027-03-05', '18:00')
  expect(await isFree({ date: '2027-03-05', startTime: '19:00' })).toBe(false)
  expect(await isFree({ date: '2027-03-05', startTime: '20:00', endTime: '21:00' })).toBe(true)
})
