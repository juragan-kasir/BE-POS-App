process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// Overtime approved after a month was already posted used to be marked
// "posted" while its amount never reached the ledger: the journal was keyed
// by month, so the second posting got the first entry back. Overtime without
// a rate was also marked posted, at Rp0.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const TAG = 'OT_LATE'
const MONTH = '2026-11'
let store, shift, admin, cook, helper, token

const as = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`)
const user = (name, extra = {}) =>
  db.user.create({ userName: `${TAG}_${name}`, email: `${TAG}_${name}@example.test`, fullName: name, userType: 'user', roleType: 'user', status: 'active', store: store.id, ...extra })
const overtime = (who, hours, date = `${MONTH}-10`) =>
  db.overtime.create({ store: store.id, shift_id: shift.id, employee_id: who.id, date, start_time: '21:00', end_time: '23:00', duration_hours: hours, status: 'approved' })
const post = () => as('post', '/overtime/post-payroll').send({ store: store.id, month: MONTH })
const payable = async () => {
  const account = await db.account.findOne({ where: { store: store.id, code: '2200' } })
  if (!account) return 0
  const lines = await db.journal_entry_line.findAll({ where: { account: account.id }, raw: true })
  return lines.reduce((sum, l) => sum + Number(l.credit) - Number(l.debit), 0)
}

beforeEach(async () => {
  store = await db.location.create(await withTestTenant({ name: TAG, status: 'active' }))
  shift = await db.shift.create({ store: store.id, name: TAG, startTime: '15:00', endTime: '21:00', karyawan: [], status: 'active' })
  admin = await user('admin', { roleType: 'admin', userType: 'admin' })
  cook = await user('cook', { overtimeRate: 15000 })
  helper = await user('helper')
  token = await signSessionToken({ id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id }, JWT_SECRET)
})
afterEach(async () => {
  await db.overtime.destroy({ where: { store: store.id }, force: true })
  await db.shift.destroy({ where: { store: store.id }, force: true })
  await db.user.destroy({ where: { store: store.id }, force: true })
})

test('overtime approved after the month was posted still reaches the ledger', async () => {
  await overtime(cook, 2)
  expect((await post()).body.data).toMatchObject({ posted: 1, totalAmount: 30000 })
  expect(await payable()).toBe(30000)

  const late = await overtime(cook, 3, `${MONTH}-28`)
  expect((await post()).body.data).toMatchObject({ posted: 1, totalAmount: 45000 })
  expect(await payable()).toBe(75000)

  await overtime(cook, 1, `${MONTH}-29`)
  await post()
  expect(await payable()).toBe(90000)

  const entries = await db.journal_entry.findAll({ where: { store: store.id, sourceType: 'overtime_payroll' }, order: [['id', 'ASC']] })
  expect(entries.map((e) => e.referenceId)).toEqual([202611, -late.id, expect.any(Number)])
  expect((await late.reload()).journalId).toBe(entries[1].id)
})

test('pressing the button again posts nothing twice', async () => {
  await overtime(cook, 2)
  const results = await Promise.all([post(), post()])
  expect(results.map((r) => r.status)).toEqual([200, 200])
  expect(results.map((r) => r.body.data.posted).sort()).toEqual([0, 1])
  expect(await payable()).toBe(30000)
})

test('overtime without a rate stays unposted and names the employee', async () => {
  const waiting = await overtime(helper, 2)
  const only = await post()
  expect(only.status).toBe(400)
  expect(only.body).toMatchObject({ code: 'OVERTIME_RATE_MISSING', data: { missingRate: ['helper'] } })

  await overtime(cook, 2)
  expect((await post()).body.data).toMatchObject({ posted: 1, totalAmount: 30000, missingRate: ['helper'] })
  expect((await waiting.reload()).accounting_status).toBe('unposted')

  // Fill in the rate the way the employee form does, then post again.
  const edit = await as('put', '/employee/edit-employee').send({ id: helper.id, overtimeRate: '12500' })
  expect(edit.status).toBe(200)
  expect((await post()).body.data).toMatchObject({ posted: 1, totalAmount: 25000, missingRate: [] })
  expect(await payable()).toBe(55000)
})

test('the employee API stores, keeps, clears and checks the overtime rate', async () => {
  const rate = async () => Number((await helper.reload()).overtimeRate)
  const edit = (data) => as('put', '/employee/edit-employee').send({ id: helper.id, ...data })
  await edit({ overtimeRate: '12500' })
  expect(await rate()).toBe(12500)
  await edit({ fullName: 'Helper' })
  expect(await rate()).toBe(12500)
  expect((await edit({ overtimeRate: '-5' })).status).toBe(400)
  await edit({ overtimeRate: '' })
  expect(await rate()).toBe(0)
})
