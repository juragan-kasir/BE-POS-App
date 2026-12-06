process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// G-14 / BR-CASH-009: opening and closing balances are whole rupiah. A
// fractional count must be rejected (422) before persistence — the
// `openingBalance`/`closingBalance` columns are INTEGER, so Postgres would
// otherwise silently ROUND the value instead of rejecting it.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
let seq = 0
const unique = (p) => `${p}_${Date.now()}_${++seq}`

const cashierMenu = [
  { menu: '/home', view: true, add: true },
  { menu: '/cash-register/current', view: true, add: true }
]

let store
const users = []

const cashier = async () => {
  const user = await db.user.create({
    userName: unique('g14'),
    email: `${unique('g14')}@test.com`,
    roleType: 'kasir',
    userType: 'user',
    store: store.id,
    status: 'active',
    accessMenu: cashierMenu
  })
  users.push(user.id)
  return signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'kasir', store: store.id },
    JWT_SECRET
  )
}

const openReq = (token, openingBalance) =>
  request(app)
    .post('/cash-register/open')
    .set('Authorization', `Bearer ${token}`)
    .query({ store: store.id })
    .send({ openingBalance })

const closeReq = (token, id, closingBalance) =>
  request(app)
    .put(`/cash-register/close/${id}`)
    .set('Authorization', `Bearer ${token}`)
    .query({ store: store.id })
    .send({ closingBalance })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('G14_STORE'), status: 'active' }))
})

afterEach(async () => {
  await db.cashMovement.destroy({ where: { store: store.id }, force: true })
  await db.cashRegister.destroy({ where: { store: store.id }, force: true })
})

afterAll(async () => {
  await db.auditLog.destroy({ where: { userId: users }, force: true, __auditMaintenance: true })
  await db.authorizationContextSession.destroy({ where: { userId: users } })
  await db.user.destroy({ where: { id: users }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

describe('G-14 opening/closing balances must be whole rupiah (BR-CASH-009)', () => {
  test('a whole-rupiah opening balance is accepted and stored exactly', async () => {
    const token = await cashier()
    const res = await openReq(token, 100000)
    expect(res.status).toBe(201)
    const register = await db.cashRegister.findByPk(res.body.data.id)
    expect(Number(register.openingBalance)).toBe(100000)
  })

  test('a fractional opening balance is rejected with 422 and nothing is persisted', async () => {
    const token = await cashier()
    const res = await openReq(token, 100000.5)
    expect(res.status).toBe(422)
    expect(res.body.message).toMatch(/openingBalance/)
    expect(await db.cashRegister.count({ where: { store: store.id } })).toBe(0)
  })

  test('a fractional opening balance sent as a string is rejected with 422', async () => {
    const token = await cashier()
    const res = await openReq(token, '150000.25')
    expect(res.status).toBe(422)
    expect(await db.cashRegister.count({ where: { store: store.id } })).toBe(0)
  })

  test('a fractional closing balance is rejected with 422 and the register stays open', async () => {
    const token = await cashier()
    const opened = await openReq(token, 100000)
    expect(opened.status).toBe(201)

    const res = await closeReq(token, opened.body.data.id, 100000.5)
    expect(res.status).toBe(422)
    expect(res.body.message).toMatch(/closingBalance/)
    expect((await db.cashRegister.findByPk(opened.body.data.id)).status).toBe('open')
  })
})
