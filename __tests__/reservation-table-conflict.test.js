process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// One table cannot be promised to two parties at the same time.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const SUFFIX = Date.now()
const DATE = '2027-03-05'

let store
let user
let token
let table
let other

const send = (method, path, body) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body)

const book = (startTime, endTime, extra = {}) =>
  send('post', '/reservation', {
    store: store.id,
    customerName: 'Budi',
    guestCount: 2,
    reservationDate: DATE,
    startTime,
    endTime,
    tableId: table.id,
    ...extra
  })
const booked = async (...args) => {
  const res = await book(...args)
  expect(res.status).toBe(201)
  return res.body.data.id
}
const change = (id, body) => send('put', `/reservation/${id}`, body)

const expectConflict = (res) => {
  expect(res.status).toBe(409)
  expect(res.body.code).toBe('RESERVATION_TABLE_CONFLICT')
}
const mkTable = (name) =>
  db.table.create({ store: store.id, name: `${name}${SUFFIX}`, status: 'available' })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `RTC_${SUFFIX}` }))
  user = await db.user.create({
    userName: `rtc_${SUFFIX}`,
    roleType: 'admin',
    store: store.id,
    password: 'x'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  table = await mkTable('A')
  other = await mkTable('B')
})

afterEach(async () => {
  await db.reservation.destroy({ where: { store: store.id }, force: true })
  await db.table.update({ status: 'available' }, { where: { store: store.id } })
})

afterAll(async () => {
  await db.table.destroy({ where: { store: store.id }, force: true })
  await db.user.destroy({ where: { id: user.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

test('an overlapping reservation of the same table is refused', async () => {
  await booked('18:00', '20:00')
  expectConflict(await book('19:00', '21:00'))
  expect(await db.reservation.count({ where: { store: store.id } })).toBe(1)
})

test('right after it, another table, no table, or another day is fine', async () => {
  await booked('18:00', '20:00')
  await booked('20:00', '22:00')
  await booked('18:00', '20:00', { tableId: other.id })
  await booked('18:00', '20:00', { tableId: null })
  await booked('18:00', '20:00', { reservationDate: '2027-03-06' })
})

test('a reservation past midnight holds its table on the next date', async () => {
  await booked('23:00', '01:00')
  expectConflict(await book('00:30', '02:00', { reservationDate: '2027-03-06' }))
  await booked('01:00', '02:00', { reservationDate: '2027-03-06' })
})

test('a cancelled reservation frees its table, and cannot come back once it is taken', async () => {
  const first = await booked('18:00', '20:00')
  expect((await change(first, { status: 'cancelled' })).status).toBe(200)
  await booked('19:00', '21:00')
  expectConflict(await change(first, { status: 'pending' }))
})

test('moving a reservation is checked, its own time is not a conflict', async () => {
  await booked('18:00', '20:00')
  const later = await booked('20:00', '22:00')
  expect((await change(later, { startTime: '20:30' })).status).toBe(200)
  expectConflict(await change(later, { startTime: '19:00' }))
  const row = await db.reservation.findByPk(later)
  expect(row.startTime).toBe('20:30:00')
  expect((await change(later, { tableId: other.id, startTime: '19:00' })).status).toBe(200)
  expectConflict(await change(later, { tableId: table.id }))
})

test('an old double booking can be edited; only one of the two can be confirmed', async () => {
  const row = {
    store: store.id,
    tableId: table.id,
    customerName: 'Ani',
    reservationDate: DATE,
    startTime: '18:00',
    endTime: '20:00',
    status: 'pending'
  }
  const [a, b] = await db.reservation.bulkCreate([row, row])
  expect((await change(b.id, { notes: 'dekat jendela' })).status).toBe(200)
  expect((await change(a.id, { status: 'confirmed' })).status).toBe(200)
  expectConflict(await change(b.id, { status: 'confirmed' }))
  expect((await change(b.id, { status: 'cancelled' })).status).toBe(200)
})

test('five requests at once: one gets the table', async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => book('18:00', '20:00')))
  expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409, 409, 409])
})

test('a table confirmed for one evening is still offered for another', async () => {
  const id = await booked('18:00', '20:00')
  expect((await change(id, { status: 'confirmed' })).status).toBe(200)
  await db.table.update({ status: 'maintenance' }, { where: { id: other.id } })
  const free = async (date) => {
    const res = await request(app)
      .get('/reservation/available-tables/list')
      .query({ store: store.id, date, startTime: '18:00', endTime: '20:00' })
      .set('Authorization', `Bearer ${token}`)
    return res.body.data.map((row) => row.id)
  }
  expect(await free(DATE)).toEqual([])
  expect(await free('2027-03-10')).toEqual([table.id])
})
