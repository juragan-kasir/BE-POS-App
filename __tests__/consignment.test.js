process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// A neighbour leaves 50 gorengan in the morning at Rp1.500, the outlet sells
// them at Rp2.000 and pays for what is gone at night. Stock, drawer, profit,
// cash flow and journal all have to tell the same story.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
const world = {}
let seq = 0

const outlet = async (name, attrs, roleType = 'admin') => {
  const store = attrs?.id ? attrs : await db.location.create(attrs || (await withTestTenant({ name: `${name}_${RUN}`, status: 'active' })))
  const user = await db.user.create({ userName: `${name}_${roleType}_${RUN}`.toLowerCase(), roleType, store: store.id, password: 'x' })
  const token = await signSessionToken({ id: user.id, userName: user.userName, roleType, store: store.id }, JWT_SECRET)
  return { store, user, token }
}
const goods = async (name, attrs = {}) => {
  const row = await db.product.create({
    nameProduct: `${name} ${(seq += 1)}`,
    category: world.category.id,
    price: 2000,
    stock: 0,
    costPrice: 0,
    status: 'active',
    inventoryMode: 'stocked',
    tenantId: world.store.tenantId,
    ...attrs
  })
  await db.product_store.create({ product: row.id, store: world.store.id })
  return row
}
const call = (method, path, body, token = world.token) => {
  const req = request(app)[method](path).set('Authorization', `Bearer ${token}`)
  return body ? req.send(body) : req
}
const receive = (items, more = {}, token) =>
  call('post', '/consignment', { consignorName: 'Bu Sri', items: items.map(([p, qty, unitCost]) => ({ productId: p.id, qty, unitCost })), ...more }, token)
const settle = (id, items, more = {}, token) =>
  call('post', `/consignment/${id}/settle`, { items: items.map(([p, qtyLeft]) => ({ productId: p.id, qtyLeft })), paymentMethod: 'cash', ...more }, token)
const sell = async (product, quantity) => {
  const total = product.price * quantity
  const res = await call('post', '/order/create', {
    store: world.store.id,
    paymentMethod: 'cash',
    cashAmount: total,
    changeAmount: 0,
    expectedTotal: total,
    idempotencyKey: `csg-${RUN}-${(seq += 1)}`,
    items: [{ product: product.id, quantity, price: product.price }]
  })
  expect([res.status, res.status < 300 ? '' : JSON.stringify(res.body)]).toEqual([201, ''])
}
const stockOf = async (p) => {
  const row = await db.product_store_stock.findOne({ where: { product: p.id, store: world.store.id } })
  return [Number((await db.product.findByPk(p.id)).stock), Number(row?.stock ?? 0)]
}
const profit = async () => {
  const res = await call('get', `/report/data/daily?startDate=${today()}&endDate=${today()}`)
  const row = (res.body.data?.rows || res.body.data)?.[0] || {}
  return { hpp: row.totalHpp || 0, lost: row.wasteValue || 0, net: row.netProfit || 0 }
}
const paidOut = async () =>
  (await call('get', `/report/cash-flow?startDate=${today()}&endDate=${today()}`)).body.data.pengeluaranPurchasePayment

beforeAll(async () => {
  Object.assign(world, await outlet('CSG'))
  world.kasir = (await outlet('CSG', world.store, 'kasir')).token
  world.category = await db.category.create({ name: `CSG ${RUN}`, store: world.store.id, status: 'active' })
  const other = await db.tenant.create({ code: `csg-x-${RUN}`, name: 'Other', status: 'active' })
  world.foreign = await outlet('CSGX', { name: `CSGX_${RUN}`, status: 'active', tenantId: other.id })
  await db.taxConfig.create({ store: world.store.id, name: 'PPN 0%', rate: 0, isActive: true, status: 'active' })
  const opened = await call('post', '/cash-register/open', { store: world.store.id, user: world.user.id, openingBalance: 100000 })
  expect(opened.status).toBeLessThan(300)
  world.register = await db.cashRegister.findOne({ where: { store: world.store.id, status: 'open' } })
})

test('a day of gorengan: 50 in, 40 rung up, 8 left → 42 paid, 2 lost', async () => {
  const fritter = await goods('Gorengan')
  const res = await receive([[fritter, 50, 1500]])
  expect(res.status).toBe(201)
  expect(await stockOf(fritter)).toEqual([50, 50])
  expect(await paidOut()).toBe(0)

  await sell(fritter, 40)
  const [open] = (await call('get', '/consignment?status=open')).body.data
  expect(open.items[0]).toMatchObject({ qtyIn: 50, qtySold: 40, qtyRemaining: 10, unitCost: 1500, price: 2000 })

  const done = await settle(open.id, [[fritter, 8]], { paymentMethod: 'drawer' })
  expect(done.status).toBe(200)
  expect(done.body.data).toMatchObject({ status: 'settled', paidAmount: 63000, paymentMethod: 'drawer' })
  expect(done.body.data.items[0]).toMatchObject({ qtyLeft: 8, qtyMissing: 2, qtySold: 40 })
  expect(await stockOf(fritter)).toEqual([0, 0])

  // 40 × (2.000 − 1.500) = 20.000, minus two pieces paid for but not sold.
  expect(await profit()).toEqual({ hpp: 60000, lost: 3000, net: 17000 })
  expect(await paidOut()).toBe(63000)

  const [out] = await db.cashMovement.findAll({ where: { cashRegisterId: world.register.id } })
  expect(out).toMatchObject({ type: 'cash_out', amount: 63000, status: 'active' })

  const entry = await db.journal_entry.findOne({ where: { store: world.store.id, sourceType: 'consignment', referenceId: open.id } })
  const lines = await db.journal_entry_line.findAll({ where: { journalEntry: entry.id } })
  const sum = (key) => lines.reduce((a, l) => a + Number(l[key]), 0)
  expect([sum('debit'), sum('credit')]).toEqual([66000, 66000])
})

test('leftover crackers can stay: only what is gone is paid, the rest opens a new consignment', async () => {
  const cracker = await goods('Krupuk')
  const id = (await receive([[cracker, 30, 1000]], { consignorName: 'Pak Joko' })).body.data.id
  await sell(cracker, 12)
  const done = await settle(id, [[cracker, 18]], { keepLeftovers: true })
  expect(done.body.data.paidAmount).toBe(12000)
  expect(await stockOf(cracker)).toEqual([18, 18])
  const [next] = (await call('get', '/consignment?status=open')).body.data
  expect(next).toMatchObject({ consignorName: 'Pak Joko', carriedFromId: id })
  expect(next.items[0]).toMatchObject({ qtyIn: 18, qtySold: 0, unitCost: 1000 })
  expect((await call('get', '/consignment')).body.consignors).toEqual(['Bu Sri', 'Pak Joko'])
})

test('counting more than the cashier left over is refused and nothing changes', async () => {
  const fritter = await goods('Tahu')
  const id = (await receive([[fritter, 10, 1500]])).body.data.id
  await sell(fritter, 4)
  const res = await settle(id, [[fritter, 7]])
  expect([res.status, res.body.code, res.body.max]).toEqual([409, 'CONSIGNMENT_LEFT_TOO_MANY', 6])
  expect(await stockOf(fritter)).toEqual([6, 6])
  expect((await db.consignment.findByPk(id)).status).toBe('open')
})

test('two clicks at once: one receipt, one payment', async () => {
  const fritter = await goods('Tempe')
  const key = { idempotencyKey: `k-${RUN}` }
  const both = await Promise.all([receive([[fritter, 20, 1000]], key), receive([[fritter, 20, 1000]], key)])
  expect(both.map((r) => r.status).sort()).toEqual([200, 201])
  expect(await stockOf(fritter)).toEqual([20, 20])
  const id = both[0].body.data.id
  const pays = await Promise.all([settle(id, [[fritter, 0]], { paymentMethod: 'drawer' }), settle(id, [[fritter, 0]], { paymentMethod: 'drawer' })])
  expect(pays.map((r) => r.status).sort()).toEqual([200, 409])
  expect(await db.cashMovement.count({ where: { store: world.store.id, amount: 20000 } })).toBe(1)
})

test('a wrong entry can be cancelled until something is sold', async () => {
  const fritter = await goods('Pisang')
  const first = (await receive([[fritter, 10, 1500]])).body.data.id
  expect((await call('post', `/consignment/${first}/cancel`)).body.data.status).toBe('cancelled')
  expect(await stockOf(fritter)).toEqual([0, 0])
  const second = (await receive([[fritter, 10, 1500]])).body.data.id
  await sell(fritter, 1)
  expect((await call('post', `/consignment/${second}/cancel`)).body.code).toBe('CONSIGNMENT_ALREADY_SOLD')
})

test('own stock, recipes, a closed drawer and other people are refused', async () => {
  const own = await goods('Punya Sendiri', { stock: 5 })
  expect((await receive([[own, 10, 1000]])).body.code).toBe('PRODUCT_HAS_STOCK')
  const recipe = await goods('Resep', { inventoryMode: 'make_to_order' })
  expect((await receive([[recipe, 10, 1000]])).body.code).toBe('PRODUCT_NOT_STOCKED')

  const fritter = await goods('Bakwan')
  expect((await receive([[fritter, 10, 1000]], {}, world.foreign.token)).status).toBe(404)
  expect((await receive([[fritter, 10, 1000]], {}, world.kasir)).status).toBe(403)
  const id = (await receive([[fritter, 10, 1000]])).body.data.id
  expect((await settle(id, [[fritter, 0]], {}, world.foreign.token)).status).toBe(404)
  await db.cashRegister.update({ status: 'closed' }, { where: { id: world.register.id } })
  const res = await settle(id, [[fritter, 0]], { paymentMethod: 'drawer' })
  expect([res.status, res.body.code]).toEqual([409, 'CASH_REGISTER_CLOSED'])
  expect(await stockOf(fritter)).toEqual([10, 10])
})
