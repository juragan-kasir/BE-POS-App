process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BR-FIN-017: after a close the Cash account follows the counted drawer; the
// difference is Cash Over/Short. Large ones wait for the owner.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { attemptJob } = require('../api/service/accountingOutboxService')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
let store, token

const call = (method, path, body = {}) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body)

// Opens with 100,000, counts `counted`, returns the register id.
const closeWith = async (counted) => {
  const open = await call('post', '/cash-register/open', { openingBalance: 100000, shift: 1 })
  expect(open.status).toBe(201)
  const closed = await call('put', `/cash-register/close/${open.body.data.id}`, { closingBalance: counted })
  expect(closed.status).toBe(200)
  return open.body.data.id
}
const journalOf = async (registerId) => {
  const entries = await db.journal_entry.findAll({
    where: { store: store.id, sourceType: 'cash_variance', referenceId: registerId },
    include: [{ model: db.journal_entry_line, as: 'lines', include: [{ model: db.account, as: 'accountData' }] }]
  })
  expect(entries.length).toBeLessThan(2)
  return entries[0] ? Object.fromEntries(entries[0].lines.map((l) => [l.accountData.code, Number(l.debit) - Number(l.credit)])) : null
}
const decide = (id, decision) => call('put', `/cash-register/${id}/decide-variance`, { decision })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'CVJ_STORE', status: 'active' }))
  const user = await db.user.create({
    userName: `cvj_${Date.now()}`,
    email: `cvj_${Date.now()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken({ id: user.id, userName: user.userName, roleType: 'admin', store: store.id }, SECRET)
})

afterAll(async () => {
  const where = { store: store.id }
  const entries = await db.journal_entry.findAll({ where, attributes: ['id'], paranoid: false })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where, force: true })
  await db.accounting_outbox.destroy({ where, force: true })
  await db.account.destroy({ where, force: true })
  await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
  await db.cashRegister.destroy({ where, force: true })
  await db.user.destroy({ where, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

test.each([
  ['5,000 short', 95000, { 1000: -5000, 6900: 5000 }],
  ['3,000 over', 103000, { 1000: 3000, 6900: -3000 }],
  ['exactly at the limit', 75000, { 1000: -25000, 6900: 25000 }],
  ['nothing missing', 100000, null]
])('a small difference is booked at the close: %s', async (_name, counted, expected) => {
  expect(await journalOf(await closeWith(counted))).toEqual(expected)
})

test('a large difference is booked only once the owner accepts it, on the day of the close', async () => {
  const id = await closeWith(40000)
  expect(await journalOf(id)).toBeNull()
  expect((await decide(id, 'approve')).status).toBe(200)
  expect(await journalOf(id)).toEqual({ 1000: -60000, 6900: 60000 })
  expect((await decide(id, 'approve')).status).toBe(409)
  expect(await journalOf(id)).toEqual({ 1000: -60000, 6900: 60000 })
})

test('the entry is dated on the day of the close, however late the decision', async () => {
  const id = await closeWith(10000)
  await db.cashRegister.update({ closedAt: new Date('2026-12-05T18:30:00Z') }, { where: { id } })
  await decide(id, 'approve')
  const entry = await db.journal_entry.findOne({ where: { store: store.id, sourceType: 'cash_variance', referenceId: id } })
  expect(entry.date).toBe('2026-12-06') // 01:30 WIB
})

test('a rejected difference stays out of the books', async () => {
  const id = await closeWith(160000)
  expect((await decide(id, 'reject')).status).toBe(200)
  expect(await journalOf(id)).toBeNull()
})

test('a retried job never books it twice', async () => {
  const id = await closeWith(99000)
  const job = await db.accounting_outbox.findOne({ where: { jobType: 'cash_variance_journal', referenceId: id } })
  await attemptJob(job)
  expect(await journalOf(id)).toEqual({ 1000: -1000, 6900: 1000 })
})
