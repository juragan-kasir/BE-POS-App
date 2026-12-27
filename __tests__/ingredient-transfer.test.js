process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')

// The kitchen cooks ginger tea and buys beef for every branch. Sending them
// moves the stock AND the cost, so the branch knows what a glass costs.

const stamp = Date.now()
const stores = []
let kitchen
let branch
let stranger
let strangerTenant
let user
let token

const makeStore = async (name, extra) => {
  const row = await db.location.create(
    extra || (await withTestTenant({ name: `${name}_${stamp}`, status: 'active' }))
  )
  stores.push(row.id)
  return row
}
const makeIngredient = (store, name, fields) =>
  db.ingredient.create({ store: store.id, name: `${name} ${stamp}`, status: 'active', ...fields })
const tea = (store, stock, perMl) =>
  makeIngredient(store, 'Wedang Jahe', {
    unit: 'liter', baseUnit: 'ml', conversionFactor: 1000,
    stock, costPrice: perMl * 1000, exactBaseCost: perMl
  })
const beef = (store, stock) =>
  makeIngredient(store, 'Daging', {
    unit: 'kg', baseUnit: 'gram', conversionFactor: 1000, stock, costPrice: 120000, exactBaseCost: 120
  })
const line = (ingredient, qty, unit) => ({ ingredientId: ingredient.id, qty, unit })
const send = (items, extra = {}) =>
  request(app)
    .post('/pos/transfer')
    .set('Authorization', `Bearer ${token}`)
    .send({ fromStore: kitchen.id, toStore: branch.id, items, ...extra })
const act = (id, action) =>
  request(app).put(`/pos/transfer/${id}/${action}`).set('Authorization', `Bearer ${token}`)
const at = (store) =>
  db.ingredient.findAll({ where: { store: store.id }, order: [['id', 'ASC']] })

beforeAll(async () => {
  kitchen = await makeStore('KITCHEN')
  branch = await makeStore('BRANCH', {
    name: `BRANCH_${stamp}`, status: 'active', tenantId: kitchen.tenantId
  })
  strangerTenant = await db.tenant.create({ code: `trf-${stamp}`, name: 'Usaha Lain' })
  stranger = await makeStore('STRANGER', {
    name: `STRANGER_${stamp}`, status: 'active', tenantId: strangerTenant.id
  })
  user = await db.user.create({
    userName: `transfer_${stamp}`, email: `transfer-${stamp}@test.com`,
    roleType: 'super_admin', userType: 'admin', store: null, status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'super_admin' },
    process.env.JWT_SECRET_KEY || 'secret-key-user'
  )
})

afterEach(async () => {
  const ids = (await db.stock_transfer.findAll({ where: { fromStore: stores } })).map((t) => t.id)
  await db.stock_transfer_item.destroy({ where: { stockTransfer: ids }, force: true })
  await db.stock_transfer.destroy({ where: { id: ids }, force: true })
  await db.stock_history.destroy({ where: { store: stores }, force: true })
  await db.ingredient.destroy({ where: { store: stores }, force: true })
})

afterAll(async () => {
  await db.user.destroy({ where: { id: user.id }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: strangerTenant.id }, force: true })
})

test('5 liters of tea and 2.5 kg of beef arrive with their cost', async () => {
  const jahe = await tea(kitchen, 10000, 8.3)
  const daging = await beef(kitchen, 4000)
  const own = await tea(branch, 1000, 10)

  const sent = await send([line(jahe, 5, 'liter'), line(daging, 2.5, 'kg')], {
    reason: 'Stok cabang habis', expectedArrival: '2026-12-28'
  })
  expect(sent.status).toBe(201)
  expect(sent.body.data).toMatchObject({ reason: 'Stok cabang habis', expectedArrival: '2026-12-28' })
  expect((await at(kitchen)).map((i) => Number(i.stock))).toEqual([5000, 1500])
  // On the way: not at the branch yet.
  expect((await at(branch)).map((i) => Number(i.stock))).toEqual([1000])

  expect((await act(sent.body.data.id, 'receive')).status).toBe(200)
  const [teaRow, beefRow] = await at(branch)
  expect(teaRow.id).toBe(own.id)
  expect(Number(teaRow.stock)).toBe(6000)
  // (1.000 × 10 + 5.000 × 8,3) ÷ 6.000
  expect(Number(teaRow.exactBaseCost)).toBeCloseTo(8.58333333, 7)
  expect(teaRow.costPrice).toBe(8583)
  expect(beefRow).toMatchObject({ name: daging.name, unit: 'kg', baseUnit: 'gram', costPrice: 120000, status: 'active' })
  expect(Number(beefRow.stock)).toBe(2500)

  // Received once only.
  expect((await act(sent.body.data.id, 'receive')).status).toBe(400)
  expect(Number((await at(branch))[0].stock)).toBe(6000)

  const detail = await request(app)
    .get(`/pos/transfer/${sent.body.data.id}`)
    .set('Authorization', `Bearer ${token}`)
  expect(detail.body.data.items.map((i) => [i.ingredientName, Number(i.qty), i.unit])).toEqual([
    [jahe.name, 5, 'liter'],
    [daging.name, 2.5, 'kg']
  ])
})

test('a cancelled delivery comes back at the cost it left with', async () => {
  const jahe = await tea(kitchen, 10000, 8)
  const sent = await send([line(jahe, 4000, 'ml')])
  expect(sent.status).toBe(201)
  // Cheaper tea is cooked while the bottles are on the road.
  await jahe.update({ stock: 6000, costPrice: 6000, exactBaseCost: 6 })
  expect((await act(sent.body.data.id, 'cancel')).status).toBe(200)
  await jahe.reload()
  expect(Number(jahe.stock)).toBe(10000)
  expect(Number(jahe.exactBaseCost)).toBeCloseTo(6.8, 8) // (6.000 × 6 + 4.000 × 8) ÷ 10.000
  expect(await at(branch)).toHaveLength(0)
})

test('more than there is, or a line without a stock match, moves nothing', async () => {
  const jahe = await tea(kitchen, 1000, 8)
  const daging = await beef(kitchen, 1000)
  const res = await send([line(daging, 1, 'kg'), line(jahe, 2, 'liter')])
  expect(res.status).toBe(409)
  expect(res.body.message).toContain(jahe.name)
  expect((await at(kitchen)).map((i) => Number(i.stock))).toEqual([1000, 1000])
  expect(await db.stock_transfer.count({ where: { fromStore: kitchen.id } })).toBe(0)
})

test('a different unit at the branch is refused before anything leaves', async () => {
  const jahe = await tea(kitchen, 1000, 8)
  await makeIngredient(branch, 'Wedang Jahe', { unit: 'gelas', baseUnit: 'gelas', conversionFactor: 1, stock: 3 })
  const res = await send([line(jahe, 500, 'ml')])
  expect(res.status).toBe(409)
  expect(res.body.message).toContain('gelas')
  await jahe.reload()
  expect(Number(jahe.stock)).toBe(1000)
})

test('the same request twice sends once; the same key with other goods is refused', async () => {
  const jahe = await tea(kitchen, 1000, 8)
  const key = { idempotencyKey: `trf-${stamp}` }
  const [a, b] = await Promise.all([send([line(jahe, 300, 'ml')], key), send([line(jahe, 300, 'ml')], key)])
  expect([a.status, b.status].sort()).toEqual([200, 201])
  await jahe.reload()
  expect(Number(jahe.stock)).toBe(700)
  expect((await send([line(jahe, 400, 'ml')], key)).status).toBe(409)
})

test('two deliveries of a new ingredient received at once create it once', async () => {
  const daging = await beef(kitchen, 4000)
  const one = await send([line(daging, 1, 'kg')])
  const two = await send([line(daging, 2, 'kg')])
  const done = await Promise.all([act(one.body.data.id, 'receive'), act(two.body.data.id, 'receive')])
  expect(done.map((r) => r.status)).toEqual([200, 200])
  const rows = await at(branch)
  expect(rows).toHaveLength(1)
  expect(Number(rows[0].stock)).toBe(3000)
  expect(Number(rows[0].exactBaseCost)).toBe(120)
})

test('nothing goes to another business, and another store’s ingredient cannot be sent', async () => {
  const jahe = await tea(kitchen, 1000, 8)
  const foreign = await tea(stranger, 1000, 8)
  expect((await send([line(jahe, 100, 'ml')], { toStore: stranger.id })).status).toBe(422)
  expect((await send([line(foreign, 100, 'ml')])).status).toBe(404)
  expect((await send([{ qty: 1, unit: 'ml' }])).status).toBe(400)
  await jahe.reload()
  expect(Number(jahe.stock)).toBe(1000)
})
