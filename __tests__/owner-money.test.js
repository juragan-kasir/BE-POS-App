process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BR-FIN-018: drawings, capital, transfers and other income, from the drawer,
// the bank or cash kept elsewhere. Only other income may change profit.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { getStoreLocalDate } = require('../utils/businessDate')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const URL = '/accounting/owner-money'
const TODAY = getStoreLocalDate('Asia/Jakarta')
const YESTERDAY = new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)
let store, other, token, otherToken, cashierToken
let n = 0

const send = (method, url, body, t = token) => request(app)[method](url).set('Authorization', `Bearer ${t}`).send(body)
const add = (body, t) => send('post', URL, { date: TODAY, idempotencyKey: `owner-money-${++n}`, ...body }, t)
const page = async (q = `?startDate=${YESTERDAY}&endDate=${TODAY}`, t) => {
  const res = await send('get', `${URL}${q}`, undefined, t)
  expect(res.status).toBe(200)
  return res.body.data
}
const books = async () => {
  const { body } = await send('get', '/accounting/balance-sheet')
  expect(body.data.balanced).toBe(true)
  const net = Object.fromEntries([...body.data.assets, ...body.data.equity].map((r) => [r.code, Number(r.net)]))
  return { cash: net[1000] || 0, bank: net[1400] || 0, capital: -(net[3000] || 0), drawings: net[3200] || 0, profit: -(net.RETAINED || 0) }
}
const change = async (act) => {
  const a = await books()
  await act()
  const b = await books()
  return Object.fromEntries(Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => [k, b[k] - a[k]]))
}
const login = async (name, roleType, at) => {
  const user = await db.user.create({
    userName: `${name}_${Date.now()}`,
    email: `${name}_${Date.now()}@test.com`,
    fullName: name,
    roleType,
    userType: roleType,
    store: at.id,
    status: 'active'
  })
  return signSessionToken({ id: user.id, userName: user.userName, roleType, store: at.id }, SECRET)
}
const openDrawer = async () => {
  const res = await send('post', '/cash-register/open', { openingBalance: 100000, shift: 1 })
  expect(res.status).toBe(201)
  return res.body.data.id
}
const closeDrawer = (id, closingBalance) => send('put', `/cash-register/close/${id}`, { closingBalance })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: 'OWM_STORE', status: 'active' }))
  other = await db.location.create(await withTestTenant({ name: 'OWM_OTHER', status: 'active' }))
  token = await login('owm', 'admin', store)
  otherToken = await login('owmo', 'admin', other)
  cashierToken = await login('owmc', 'user', store)
})

afterAll(async () => {
  const where = { store: [store.id, other.id] }
  const entries = await db.journal_entry.findAll({ where, attributes: ['id'], paranoid: false })
  await db.journal_entry_line.destroy({ where: { journalEntry: entries.map((e) => e.id) }, force: true })
  await db.journal_entry.destroy({ where, force: true })
  await db.accounting_outbox.destroy({ where, force: true })
  await db.account.destroy({ where, force: true })
  await db.cashMovement.destroy({ where, force: true })
  await db.cashRegister.destroy({ where, force: true })
  await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
  await db.user.destroy({ where, force: true })
  await db.location.destroy({ where: { id: [store.id, other.id] }, force: true })
})

describe('money outside the drawer', () => {
  test.each([
    ['capital into the bank', { kind: 'capital', to: 'bank', amount: 1000000 }, { bank: 1000000, capital: 1000000 }],
    ['drawing from the bank', { kind: 'draw', from: 'bank', amount: 250000 }, { bank: -250000, drawings: 250000 }],
    ['drawing from kept cash', { kind: 'draw', from: 'cash', amount: 20000 }, { cash: -20000, drawings: 20000 }],
    ['bank to kept cash', { kind: 'transfer', from: 'bank', to: 'cash', amount: 300000 }, { bank: -300000, cash: 300000 }],
    ['kept cash to bank', { kind: 'transfer', from: 'cash', to: 'bank', amount: 50000 }, { bank: 50000, cash: -50000 }],
    ['other income', { kind: 'other_income', to: 'bank', amount: 75000, notes: 'Sewa lapak' }, { bank: 75000, profit: 75000 }]
  ])('%s', async (_name, body, expected) => {
    expect(
      await change(async () => {
        const res = await add(body)
        expect(res.status).toBe(201)
        expect(res.body.data.status).toBe('active')
      })
    ).toEqual(expected)
    const [row] = (await page()).rows
    expect(row).toMatchObject({ kind: body.kind, from: body.from || null, to: body.to || null, amount: body.amount, date: TODAY, status: 'active', canCancel: true, by: 'owm' })
  })

  test('the balances on the page are the ones in the books', async () => {
    const b = await books()
    expect((await page()).balances).toEqual({ cash: b.cash, bank: b.bank })
  })

  test('cancelling undoes it once, on the same day', async () => {
    let id
    expect(
      await change(async () => {
        id = (await add({ kind: 'capital', to: 'bank', amount: 111, date: YESTERDAY })).body.data.id
        expect((await send('delete', `${URL}/${id}`)).status).toBe(200)
      })
    ).toEqual({})
    const row = (await page()).rows.find((r) => r.id === id)
    expect(row).toMatchObject({ status: 'reversed', canCancel: false, date: YESTERDAY })
    const again = await send('delete', `${URL}/${id}`)
    expect([again.status, again.body.code]).toEqual([409, 'ALREADY_CANCELLED'])
    const reversal = await db.journal_entry.findOne({ where: { store: store.id, sourceType: 'owner_money_reversal' } })
    expect(reversal.date).toBe(YESTERDAY)
  })

  test('the same form sent twice, one after the other or at once, is saved once', async () => {
    const body = { kind: 'draw', from: 'bank', amount: 7000, date: TODAY, idempotencyKey: 'same-form-1' }
    expect(
      await change(async () => {
        const both = await Promise.all([send('post', URL, body), send('post', URL, body)])
        for (const r of both) expect([200, 201]).toContain(r.status)
        expect(both[0].body.data.id).toBe(both[1].body.data.id)
        expect((await send('post', URL, body)).status).toBe(200)
      })
    ).toEqual({ bank: -7000, drawings: 7000 })
    const changed = await send('post', URL, { ...body, amount: 8000 })
    expect([changed.status, changed.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED'])
  })
})

describe('refused', () => {
  const ok = { kind: 'draw', from: 'bank', amount: 1000 }
  test.each([
    ['unknown kind', { ...ok, kind: 'gift' }, 'INVALID_CHOICE'],
    ['inherited name as kind', { ...ok, kind: 'constructor' }, 'INVALID_CHOICE'],
    ['no place', { ...ok, from: undefined }, 'INVALID_CHOICE'],
    ['zero', { ...ok, amount: 0 }, 'INVALID_AMOUNT'],
    ['negative', { ...ok, amount: -5 }, 'INVALID_AMOUNT'],
    ['fraction', { ...ok, amount: 10.5 }, 'INVALID_AMOUNT'],
    ['a list as amount', { ...ok, amount: [5] }, 'INVALID_AMOUNT'],
    ['same place twice', { kind: 'transfer', from: 'bank', to: 'bank', amount: 5 }, 'SAME_PLACE'],
    ['income without a source', { kind: 'other_income', to: 'bank', amount: 5, notes: ' ' }, 'NOTES_REQUIRED'],
    ['tomorrow', { ...ok, date: '2999-01-01' }, 'DATE_IN_FUTURE'],
    ['not a date', { ...ok, date: '2026-02-31' }, 'INVALID_DATE'],
    ['no key', { ...ok, idempotencyKey: undefined }, 'IDEMPOTENCY_KEY_REQUIRED'],
    ['drawer, yesterday', { ...ok, from: 'drawer', date: YESTERDAY }, 'DRAWER_IS_TODAY'],
    ['drawer that is closed', { ...ok, from: 'drawer' }, 'DRAWER_CLOSED']
  ])('%s', async (_name, body, code) => {
    let res
    expect(await change(async () => { res = await add(body) })).toEqual({})
    expect(res.body.code).toBe(code)
    expect(res.status).toBe(code === 'DRAWER_CLOSED' ? 409 : 400)
  })

  test('a cashier, and the owner of another business', async () => {
    expect((await add(ok, cashierToken)).status).toBe(403)
    expect((await send('get', URL, undefined, cashierToken)).status).toBe(403)
    const mine = (await add(ok)).body.data.id
    expect((await send('delete', `${URL}/${mine}`, undefined, otherToken)).status).toBe(404)
    expect((await add({ ...ok, store: store.id }, otherToken)).status).toBe(403)
    expect((await page(undefined, otherToken)).rows).toEqual([])
  })
})

describe('money in the drawer', () => {
  let register
  beforeAll(async () => { register = await openDrawer() })

  test.each([
    ['drawing', { kind: 'draw', from: 'drawer', amount: 10000 }, { cash: -10000, drawings: 10000 }],
    ['capital', { kind: 'capital', to: 'drawer', amount: 40000 }, { cash: 40000, capital: 40000 }],
    ['other income', { kind: 'other_income', to: 'drawer', amount: 6000, notes: 'Jual kardus' }, { cash: 6000, profit: 6000 }],
    ['to the bank', { kind: 'transfer', from: 'drawer', to: 'bank', amount: 15000 }, { cash: -15000, bank: 15000 }],
    ['from the bank', { kind: 'transfer', from: 'bank', to: 'drawer', amount: 5000 }, { cash: 5000, bank: -5000 }],
    ['to kept cash', { kind: 'transfer', from: 'drawer', to: 'cash', amount: 3000 }, {}]
  ])('%s', async (_name, body, expected) => {
    expect(await change(async () => expect((await add(body)).status).toBe(201))).toEqual(expected)
    const data = await page()
    expect(data.drawer.id).toBe(register)
    expect(data.rows[0]).toMatchObject({ kind: body.kind, from: body.from || null, to: body.to || null, amount: body.amount, canCancel: true })
  })

  test('the cashier has to count all of it at the close', async () => {
    const { body } = await send('get', '/cash-register/current')
    expect(Number(body.data.expectedCash)).toBe(100000 - 10000 + 40000 + 6000 - 15000 + 5000 - 3000)
  })

  test('cancelling puts it back in the drawer and the books, without an extra row', async () => {
    const before = (await page()).rows.length
    expect(
      await change(async () => {
        const { id } = (await add({ kind: 'draw', from: 'drawer', amount: 900 })).body.data
        expect((await send('delete', `${URL}/drawer-${id}`, undefined, otherToken)).status).toBe(404)
        expect((await send('delete', `${URL}/drawer-${id}`)).status).toBe(201)
      })
    ).toEqual({})
    const { rows } = await page()
    expect(rows).toHaveLength(before + 1)
    expect(rows[0]).toMatchObject({ status: 'reversed', canCancel: false })
  })

  test('above the limit it waits, and shows up as waiting', async () => {
    expect(
      await change(async () => {
        const res = await add({ kind: 'draw', from: 'drawer', amount: 600000 })
        expect(res.body.data.status).toBe('pending_approval')
        const { waiting } = await page()
        expect(waiting.movements).toEqual([expect.objectContaining({ id: res.body.data.id, amount: 600000, by: 'owm' })])
        const early = await closeDrawer(register, 1)
        expect([early.status, early.body.code]).toEqual([409, 'MOVEMENT_PENDING'])
        expect((await send('post', `/cash-register/movement/${res.body.data.id}/decide`, { decision: 'reject' })).status).toBe(200)
      })
    ).toEqual({})
    expect((await page()).waiting.movements).toEqual([])
  })

  test('a large difference at the close waits here until it is decided', async () => {
    expect((await closeDrawer(register, 23000)).status).toBe(200)
    const { drawer, waiting, rows } = await page()
    expect(drawer).toBeNull()
    expect(waiting.variances).toEqual([expect.objectContaining({ id: register, expectedCash: 123000, closingBalance: 23000, variance: -100000 })])
    expect(rows.filter((r) => r.id.startsWith('drawer-')).every((r) => !r.canCancel)).toBe(true)
    expect(
      await change(async () => {
        expect((await send('put', `/cash-register/${register}/decide-variance`, { decision: 'approve' })).status).toBe(200)
      })
    ).toEqual({ cash: -100000, profit: -100000 })
    expect((await page()).waiting.variances).toEqual([])
  })
})

test('a day before the opening balance is already in it', async () => {
  expect((await page()).opening).toBeNull()
  expect((await send('post', '/accounting/opening-balance', { date: TODAY, cash: 5 })).status).toBe(201)
  expect((await page()).opening).toMatchObject({ date: TODAY })
  const res = await add({ kind: 'draw', from: 'bank', amount: 10, date: YESTERDAY })
  expect([res.status, res.body.code]).toEqual([400, 'BEFORE_OPENING_BALANCE'])
  expect((await add({ kind: 'draw', from: 'bank', amount: 10 })).status).toBe(201)
})
