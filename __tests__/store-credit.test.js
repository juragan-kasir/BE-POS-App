process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BR-CRD-001…005: Retail store credit. Sales count on the day of the sale, an
// instalment only moves money, a return lowers the debt first.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { getStoreLocalDate } = require('../utils/businessDate')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const TODAY = getStoreLocalDate('Asia/Jakarta')
const PRICE = 50000
const COST = 30000
const PIN = '482915'
let store, other, cafe, product, owner, admin, cashier, otherOwner, cafeOwner
let n = 0

const send = (method, url, body, t = owner) => request(app)[method](url).set('Authorization', `Bearer ${t}`).send(body)
const uniq = (p) => `${p}_${Date.now()}_${++n}`
const login = async (roleType, at) => {
  const user = await db.user.create({ userName: uniq(roleType), email: `${uniq(roleType)}@test.com`, fullName: `Nama ${roleType}`, roleType, userType: roleType, store: at.id, status: 'active' })
  return signSessionToken({ id: user.id, userName: user.userName, roleType, store: at.id }, SECRET)
}
const outlet = async (businessType) => {
  const tenant = await db.tenant.create({ code: uniq('kb').toLowerCase(), name: uniq('KB'), status: 'active', businessType })
  const at = await db.location.create({ name: uniq('KB'), status: 'active', businessType, tenantId: tenant.id })
  await db.taxConfig.create({ store: at.id, name: uniq('PPN'), rate: 0, type: 'ppn', status: 'active' })
  return at
}
const newMember = (extra = {}, at = store) =>
  db.member.create({ store: at.id, name: uniq('Bu Sri'), phoneNumber: `+62812${String(Date.now()).slice(-6)}${String(++n).padStart(3, '0')}`, status: 'active', isCredit: true, creditLimit: 500000, ...extra })
const saleBody = (member, quantity = 2, credit = {}, extra = {}) => ({
  store: store.id,
  items: [{ product: product.id, quantity }],
  customerId: member?.id,
  idempotencyKey: uniq('kasbon-sale'),
  storeCredit: credit,
  ...extra
})
const sell = (member, quantity, credit, extra, t = cashier) => send('post', '/order/create', saleBody(member, quantity, credit, extra), t)
const sold = async (...args) => {
  const res = await sell(...args)
  expect([res.status, res.body.error]).toEqual([201, undefined])
  return res.body.data
}
const pay = (member, amount, extra = {}, t = cashier) =>
  send('post', `/store-credit/member/${member.id}/pay`, { amount, method: 'CASH', idempotencyKey: uniq('kasbon-pay'), ...extra }, t)
const detail = async (member) => (await send('get', `/store-credit/member/${member.id}`)).body.data
const owed = async (member) => (await detail(member)).outstanding
const books = async () => {
  const { body } = await send('get', '/accounting/balance-sheet')
  expect(body.data.balanced).toBe(true)
  const net = Object.fromEntries([...body.data.assets, ...body.data.equity].map((r) => [r.code, Number(r.net)]))
  return { cash: net[1000] || 0, bank: net[1400] || 0, owed: net[1100] || 0, profit: -(net.RETAINED || 0) }
}
const drawer = async () => Number((await send('get', `/cash-register/current`)).body.data?.expectedCash)
const change = async (act) => {
  const a = await books()
  await act()
  const b = await books()
  return Object.fromEntries(Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => [k, b[k] - a[k]]))
}
const giveBack = async (order, qty, refundMethod) => {
  const line = await db.order_item.findOne({ where: { order: order.id } })
  const made = await send('post', `/pos/order/${order.id}/return`, {
    items: [{ productId: product.id, orderItemId: line.id, qty, price: PRICE }], reason: 'Rusak', idempotencyKey: uniq('kasbon-return'), ...(refundMethod && { refundMethod })
  })
  expect([made.status, made.body.message, made.body.errors]).toEqual([201, expect.any(String), undefined])
  const id = made.body.data?.id ?? made.body.data?.salesReturn?.id
  return send('patch', `/sales-return/approve/${id}`, {})
}
const refunds = async (order) =>
  (await db.transaction.findAll({ where: { order: order.id }, order: [['id', 'ASC']] })).filter((r) => r.amount < 0).map((r) => [r.typePayment, Number(r.amount)])

beforeAll(async () => {
  store = await outlet('retail')
  other = await outlet('retail')
  cafe = await outlet('fnb')
  const category = await db.category.create({ name: uniq('KBCAT') })
  product = await db.product.create({ nameProduct: uniq('Beras'), category: category.id, price: PRICE, costPrice: COST, stock: 1000 })
  await db.product_store_stock.bulkCreate([store, cafe].map((s) => ({ product: product.id, store: s.id, stock: 1000 })))
  owner = await login('super_admin', store)
  admin = await login('admin', store)
  cashier = await login('kasir', store)
  otherOwner = await login('super_admin', other)
  cafeOwner = await login('super_admin', cafe)
  expect((await send('put', '/location/owner-pin', { store: store.id, pin: PIN })).status).toBe(200)
  const open = await send('post', '/cash-register/open', { store: store.id, openingBalance: 100000, shift: 1 })
  expect(open.status).toBe(201)
  await send('post', '/cash-register/open', { store: cafe.id, openingBalance: 0, shift: 1 }, cafeOwner)
})

describe('selling on credit', () => {
  test('is revenue and stock out today, owed not received', async () => {
    const member = await newMember()
    const cash = await drawer()
    const stock = async () => Number((await db.product_store_stock.findOne({ where: { product: product.id, store: store.id } })).stock)
    const had = await stock()
    let order
    const moved = await change(async () => { order = await sold(member, 2, {}) })
    expect(moved.owed).toBe(100000)
    expect(moved.cash).toBeUndefined()
    expect(moved.bank).toBeUndefined()
    expect(moved.profit).toBeGreaterThan(0)
    expect(await drawer()).toBe(cash)
    expect(await stock()).toBe(had - 2)
    expect(order).toMatchObject({ status: 'paid', paymentStatus: 'paid', paymentMethod: 'STORE_CREDIT', paymentMethodName: 'Kas bon' })
    const shown = (await send('get', `/order/get-order/${order.id}`)).body.data
    expect(shown.storeCredit).toMatchObject({ total: 100000, paid: 0, outstanding: 100000, status: 'UNPAID' })
  })

  test('the sales list says what is still owed, until it is paid off', async () => {
    const member = await newMember()
    const order = await sold(member, 1)
    const paidNow = await sold(null, 1, undefined, { storeCredit: undefined, paymentMethod: 'cash', cashAmount: 50000, changeAmount: 0 })
    const listed = async (extra = '') => {
      const res = await send('get', `/order/get-orders?store=${store.id}&limit=200${extra}`)
      expect(res.status).toBe(200)
      return (id) => res.body.data.find((o) => o.id === id)
    }
    const before = await listed()
    expect(before(order.id)).toMatchObject({ status: 'paid', storeCredit: { total: 50000, paid: 0, outstanding: 50000, status: 'UNPAID' } })
    expect(before(order.id).items).toHaveLength(1)
    expect(before(paidNow.id)).not.toHaveProperty('storeCredit')
    expect((await pay(member, 20000)).status).toBe(201)
    expect((await listed(`&cashRegisterId=${order.cashRegisterId}`))(order.id)).toMatchObject({ paymentMethods: ['STORE_CREDIT'], storeCredit: { paid: 20000, outstanding: 30000, status: 'PARTIAL' } })
    expect((await pay(member, 30000)).status).toBe(201)
    expect((await listed())(order.id).storeCredit).toMatchObject({ outstanding: 0, status: 'PAID' })
  })

  test('with a cash down payment: only that is in the drawer, change included', async () => {
    const member = await newMember()
    const cash = await drawer()
    let order
    expect(await change(async () => { order = await sold(member, 2, { downPayment: 30000, dueDate: TODAY }, { paymentMethod: 'cash', cashAmount: 50000, changeAmount: 20000 }) }))
      .toMatchObject({ cash: 30000, owed: 70000 })
    expect((await send('get', `/receipt/order/${order.id}`)).body.data).toMatchObject({
      total: 100000, paymentMethod: 'Kas bon', cashAmount: 50000, changeAmount: 20000,
      storeCredit: { amount: 70000, downPayment: 30000, dueDate: TODAY }
    })
    expect(await drawer()).toBe(cash + 30000)
    expect((await detail(member)).debts[0]).toMatchObject({ total: 70000, outstanding: 70000, dueDate: TODAY })
  })

  test('a down payment by transfer needs its reference and lands in the bank', async () => {
    const member = await newMember()
    const bare = await sell(member, 2, { downPayment: 40000 }, { paymentMethod: 'transfer' })
    expect([bare.status, bare.body.code]).toEqual([422, 'REFERENCE_REQUIRED'])
    expect(await change(() => sold(member, 2, { downPayment: 40000 }, { paymentMethod: 'transfer', referenceNumber: uniq('TRF') })))
      .toMatchObject({ bank: 40000, owed: 60000 })
  })

  test('the same sale sent twice is one sale; a changed one is refused', async () => {
    const member = await newMember()
    for (const [credit, extra] of [[{}, {}], [{ downPayment: 25000 }, { paymentMethod: 'cash', cashAmount: 25000, changeAmount: 0 }]]) {
      const body = saleBody(member, 1, credit, extra)
      const before = await owed(member)
      const first = await send('post', '/order/create', body, cashier)
      const again = await send('post', '/order/create', body, cashier)
      expect([first.status, again.status, again.body.data?.id]).toEqual([201, 200, first.body.data.id])
      expect(await owed(member)).toBe(before + PRICE - (credit.downPayment || 0))
      for (const wrong of [{ storeCredit: undefined, paymentMethod: 'cash', cashAmount: PRICE, changeAmount: 0 }, { storeCredit: { downPayment: 10000 } }]) {
        const res = await send('post', '/order/create', { ...body, ...wrong }, cashier)
        expect([res.status, res.body.code]).toEqual([409, 'IDEMPOTENCY_MISMATCH'])
      }
    }
  })

  test.each([
    ['no member', () => null, {}, {}, 'MEMBER_REQUIRED'],
    ['a member without permission', () => newMember({ isCredit: false }), {}, {}, 'STORE_CREDIT_NOT_ALLOWED'],
    ['an inactive member', () => newMember({ status: 'inactive' }), {}, {}, 'MEMBER_REQUIRED'],
    ['a down payment of the whole total', () => newMember(), { downPayment: 100000 }, { paymentMethod: 'cash', cashAmount: 100000, changeAmount: 0 }, 'INVALID_DOWN_PAYMENT'],
    ['a negative down payment', () => newMember(), { downPayment: -1 }, {}, 'INVALID_DOWN_PAYMENT'],
    ['a due date in the past', () => newMember(), { dueDate: '2020-01-01' }, {}, 'INVALID_DUE_DATE'],
    ['a date that does not exist', () => newMember(), { dueDate: '2099-02-31' }, {}, 'INVALID_DUE_DATE']
  ])('refuses %s and writes nothing', async (_n, who, credit, extra, code) => {
    const member = await who()
    const count = () => db.order.count({ where: { store: store.id } })
    const before = await count()
    const res = await sell(member, 2, credit, extra)
    expect([res.status, res.body.code]).toEqual([422, code])
    expect(await count()).toBe(before)
  })

  test('refuses a member of another business', async () => {
    const res = await sell(await newMember({}, other), 1)
    expect([res.status, res.body.code]).toEqual([403, 'MEMBER_OUT_OF_SCOPE'])
  })

  test('is not offered outside Retail, and nobody can pay with "store credit"', async () => {
    const guest = await newMember({}, cafe)
    const res = await send('post', '/order/create', { ...saleBody(guest), store: cafe.id }, cafeOwner)
    expect([res.status, res.body.code]).toEqual([422, 'STORE_CREDIT_UNAVAILABLE'])
    const trick = await sell(await newMember(), 1, null, { paymentMethod: 'STORE_CREDIT' })
    expect([trick.status, trick.body.code]).toEqual([422, 'INVALID_PAYMENT_METHOD'])
  })
})

describe('the limit', () => {
  test('over it the cashier needs the owner PIN; the owner does not', async () => {
    const member = await newMember({ creditLimit: 120000 })
    await sold(member, 2)
    const over = await sell(member, 1)
    expect([over.status, over.body]).toMatchObject([403, { code: 'CREDIT_LIMIT_EXCEEDED', limit: 120000, outstanding: 100000, remaining: 20000, requested: 50000 }])
    expect((await sell(member, 1, {}, {}, admin)).status).toBe(403)
    expect((await sell(member, 1, {}, { ownerPin: '000000' })).body.code).toBe('OWNER_PIN_INVALID')
    await sold(member, 1, {}, { ownerPin: PIN })
    await sold(member, 1, {}, {}, owner)
    expect(await owed(member)).toBe(200000)
  })

  test('no limit set means no limit; a limit of 0 always asks', async () => {
    await sold(await newMember({ creditLimit: null }), 20)
    expect((await sell(await newMember({ creditLimit: 0 }), 1)).status).toBe(403)
  })

  test('two sales at the same moment cannot both use the last of it', async () => {
    const member = await newMember({ creditLimit: 100000 })
    const both = await Promise.all([sell(member, 2), sell(member, 2)])
    expect(both.map((r) => r.status).filter((s) => s === 201)).toHaveLength(1)
    expect(await owed(member)).toBe(100000)
  })
})

describe('paying it back', () => {
  test('moves money, never profit; oldest debt first; with a receipt', async () => {
    const member = await newMember()
    const a = await sold(member, 1)
    const b = await sold(member, 2)
    const cash = await drawer()
    let receipt
    expect(await change(async () => { receipt = (await pay(member, 70000)).body.data })).toEqual({ cash: 70000, owed: -70000 })
    expect(await drawer()).toBe(cash + 70000)
    expect(receipt).toMatchObject({ amount: 70000, method: 'CASH', before: 150000, after: 80000, by: 'Nama kasir', member: { id: member.id } })
    expect(receipt.receiptNo).toMatch(/^KBR-\d{6,}$/)
    expect(receipt.items).toEqual([{ orderNumber: a.orderNumber, amount: 50000 }, { orderNumber: b.orderNumber, amount: 20000 }])

    expect(await change(async () => {
      expect((await pay(member, 80000, { method: 'QRIS', referenceNumber: uniq('Q') })).status).toBe(201)
    })).toEqual({ bank: 80000, owed: -80000 })
    const now = await detail(member)
    expect(now).toMatchObject({ outstanding: 0, remaining: 500000 })
    expect(now.debts.map((d) => d.status)).toEqual(['PAID', 'PAID'])
    expect(now.payments.map((p) => p.amount)).toEqual([80000, 70000])
    expect(now.payments[1]).toEqual(receipt)
  })

  test('never more than owed, never without a reference, never nothing', async () => {
    const member = await newMember()
    await sold(member, 1)
    const over = await pay(member, 50001)
    expect([over.status, over.body.code, over.body.outstanding]).toEqual([422, 'MORE_THAN_OWED', 50000])
    expect((await pay(member, 1000, { method: 'QRIS' })).body.code).toBe('REFERENCE_REQUIRED')
    for (const amount of [0, -5, 1.5, 'abc', null]) expect((await pay(member, amount)).body.code).toBe('INVALID_AMOUNT')
    for (const method of ['points', 'STORE_CREDIT', 'other']) expect((await pay(member, 1000, { method, referenceNumber: 'x' })).status).toBe(422)
    expect(await owed(member)).toBe(50000)
  })

  test('a double tap is one payment', async () => {
    const member = await newMember()
    await sold(member, 2)
    const key = uniq('double-tap')
    const both = await Promise.all([pay(member, 40000, { idempotencyKey: key }), pay(member, 40000, { idempotencyKey: key })])
    expect(both.map((r) => r.status).sort()).toEqual([200, 201])
    expect(both[0].body.data).toEqual(both[1].body.data)
    expect((await pay(member, 10000, { idempotencyKey: key })).body.code).toBe('IDEMPOTENCY_KEY_REUSED')
    expect(await owed(member)).toBe(60000)
  })

  test('the cash-flow report counts the instalment, not the credit sale', async () => {
    const flow = async () => (await send('get', `/report/cash-flow?startDate=${TODAY}&endDate=${TODAY}`)).body
    const total = (b) => JSON.stringify(b).match(/"(?:penerimaanTunai|penerimaanQris|penerimaanTransfer|lainnya)":\s*-?\d+/g).reduce((s, m) => s + Number(m.split(':')[1]), 0)
    const member = await newMember()
    const before = total(await flow())
    await sold(member, 2)
    expect(total(await flow())).toBe(before)
    await pay(member, 30000)
    expect(total(await flow())).toBe(before + 30000)
  })
})

describe('returns and voids', () => {
  test('a return lowers the debt first, then gives back what was paid', async () => {
    const member = await newMember()
    const order = await sold(member, 2)
    expect((await pay(member, 30000)).status).toBe(201)
    // The app sends the order's own method along: same as leaving it out.
    expect(await change(async () => expect((await giveBack(order, 1, 'STORE_CREDIT')).status).toBe(200))).toMatchObject({ owed: -50000 })
    expect(await refunds(order)).toEqual([['STORE_CREDIT', -50000]])
    expect(await owed(member)).toBe(20000)
    const cash = await drawer()
    expect(await change(async () => expect((await giveBack(order, 1)).status).toBe(200))).toMatchObject({ owed: -20000, cash: -30000 })
    expect(await refunds(order)).toEqual([['STORE_CREDIT', -50000], ['STORE_CREDIT', -20000], ['CASH', -30000]])
    expect(await drawer()).toBe(cash - 30000)
    expect((await detail(member)).debts[0]).toMatchObject({ outstanding: 0, returned: 70000, paid: 30000, status: 'PAID' })
  })

  test('also when staff ask for cash back', async () => {
    const member = await newMember()
    const order = await sold(member, 1, { downPayment: 20000 }, { paymentMethod: 'cash', cashAmount: 20000, changeAmount: 0 })
    expect(await change(async () => expect((await giveBack(order, 1, 'cash')).status).toBe(200))).toMatchObject({ owed: -30000, cash: -20000 })
    expect(await owed(member)).toBe(0)
  })

  const voidSale = (order) => send('put', '/order/update-status', { id: order.id, orderId: order.id, status: 'void', reason: 'Salah input', store: store.id })
  test('a void takes the debt away and undoes the sale; not once it was paid on', async () => {
    const member = await newMember()
    expect(await change(async () => {
      const order = await sold(member, 1)
      const res = await voidSale(order)
      expect([res.status, res.body.error]).toEqual([200, undefined])
    })).toEqual({})
    expect(await owed(member)).toBe(0)
    expect((await detail(member)).debts[0].status).toBe('CANCELLED')

    const second = await sold(member, 1)
    await pay(member, 10000)
    const refused = await voidSale(second)
    expect([refused.status, refused.body.code]).toEqual([409, 'STORE_CREDIT_HAS_PAYMENTS'])
    expect(await owed(member)).toBe(40000)
  })
})

describe('bad debts and access', () => {
  test('only the owner writes one off, with a reason: it becomes an expense', async () => {
    const member = await newMember()
    const order = await sold(member, 2)
    await pay(member, 40000)
    const { id } = (await detail(member)).debts[0]
    const off = (body, t) => send('post', `/store-credit/debt/${id}/write-off`, body, t)
    for (const t of [cashier, admin]) expect((await off({ reason: 'Pindah' }, t)).status).toBe(403)
    expect((await off({ reason: ' ' })).body.code).toBe('REASON_REQUIRED')
    expect((await off({ reason: 'Pindah' }, otherOwner)).status).toBe(404)
    expect(await change(async () => expect((await off({ reason: 'Pindah rumah' })).status).toBe(200))).toEqual({ owed: -60000, profit: -60000 })
    expect((await off({ reason: 'lagi' })).body.code).toBe('NOTHING_OWED')
    expect((await detail(member)).debts[0]).toMatchObject({ status: 'WRITTEN_OFF', outstanding: 0, writeOffReason: 'Pindah rumah' })
    // Money that was never received cannot be handed out through a return.
    const back = await giveBack(order, 2)
    expect([back.status, back.body.code]).toEqual([409, 'STORE_CREDIT_WRITTEN_OFF'])
  })

  test('another business sees and touches nothing', async () => {
    const member = await newMember()
    await sold(member, 1)
    expect((await send('get', `/store-credit/member/${member.id}`, undefined, otherOwner)).status).toBe(404)
    expect((await pay(member, 1000, {}, otherOwner)).status).toBe(404)
    expect((await send('get', '/store-credit/members', undefined, otherOwner)).body.data.members.map((m) => m.id)).not.toContain(member.id)
  })

  test('the list shows who owes what; a member who owes cannot be deleted', async () => {
    const member = await newMember({ creditLimit: 80000 })
    await sold(member, 1, { dueDate: TODAY })
    const { members, outstanding } = (await send('get', '/store-credit/members', undefined, cashier)).body.data
    expect(members.find((m) => m.id === member.id)).toMatchObject({ outstanding: 50000, limit: 80000, remaining: 30000, count: 1, overdue: 0 })
    expect(outstanding).toBe(members.reduce((s, m) => s + m.outstanding, 0))
    const res = await send('delete', `/member/delete-member/${member.id}`)
    expect([res.status, res.body.code]).toEqual([409, 'MEMBER_HAS_DEBT'])
  })

  test('the old receivables page cannot bypass the drawer and the books', async () => {
    const member = await newMember()
    await sold(member, 1)
    const { id } = (await detail(member)).debts[0]
    for (const res of [
      await send('post', `/accounts-receivable/${id}/pay`, { amount: 1000 }),
      await send('put', `/accounts-receivable/${id}`, { creditTerm: 30 }),
      await send('delete', `/accounts-receivable/${id}`)
    ]) expect([res.status, res.body.code, res.body.message]).toEqual([409, 'USE_STORE_CREDIT', expect.any(String)])
    expect(await owed(member)).toBe(50000)
  })
})
