process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { ingredientBaseUnitCost, resolveProductUnitCosts } = require('../api/service/itemCostService')
const { splitCost } = require('../api/service/ingredientProcessingService')

// A meatball seller: 10 kg of beef makes 140 meatballs today, 12 kg makes
// 125 tomorrow. Stock, cost per piece and the menus follow what really came
// out, to the fraction of a rupiah.
const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const SUFFIX = Date.now()

const world = {}
let seq = 0

const makeOutlet = async (name, attrs) => {
  const store = await db.location.create(
    attrs || (await withTestTenant({ name: `${name}_${SUFFIX}`, status: 'active' }))
  )
  const user = await db.user.create({
    userName: `${name.toLowerCase()}_${SUFFIX}`,
    roleType: 'admin',
    store: store.id,
    password: 'x'
  })
  const token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  return { store, user, token }
}
const item = (name, attrs = {}, store = world.store) =>
  db.ingredient.create({
    name: `${name} ${(seq += 1)}`,
    store: store.id,
    unit: 'kg',
    baseUnit: 'gram',
    conversionFactor: 1000,
    stock: 0,
    costPrice: 0,
    ...attrs
  })
const piece = (name, attrs = {}) =>
  item(name, { unit: 'butir', baseUnit: 'butir', conversionFactor: 1, ...attrs })

const call = (method, path, body, token = world.token) => {
  const req = request(app)
    [method](`/ingredient-processing${path}`)
    .set('Authorization', `Bearer ${token}`)
  return body ? req.send(body) : req
}
const run = (inputs, outputs, extra = {}) =>
  call('post', '', {
    inputs: inputs.map(([i, qty]) => ({ ingredientId: i.id, qty })),
    outputs: outputs.map(([i, qty, more]) => ({ ingredientId: i.id, qty, ...more })),
    ...extra
  })
const processed = async (...args) => {
  const res = await run(...args)
  expect([res.status, res.body.message]).toEqual([201, undefined])
  return res.body.data
}
const stockOf = async (i) => Number((await db.ingredient.findByPk(i.id)).stock)
const costOf = async (i) => ingredientBaseUnitCost(await db.ingredient.findByPk(i.id))
const receive = async (i, kg, pricePerKg) => {
  const res = await request(app)
    .post('/goods-receipt/create')
    .set('Authorization', `Bearer ${world.token}`)
    .send({
      store: world.store.id,
      items: [
        {
          ingredient: i.id,
          ingredientName: i.name,
          qtyReceived: kg,
          unit: 'kg',
          conversionToBase: 1000,
          qtyStock: kg * 1000,
          costPrice: pricePerKg,
          price: pricePerKg
        }
      ]
    })
  expect([res.status, res.body.message]).toEqual([201, expect.any(String)])
}

beforeAll(async () => {
  Object.assign(world, await makeOutlet('OLH'))
  const other = await db.tenant.create({ code: `olh-x-${SUFFIX}`, name: 'Other', status: 'active' })
  world.foreign = await makeOutlet('OLHX', {
    name: `OLHX_${SUFFIX}`,
    status: 'active',
    tenantId: other.id
  })
})

test('three market days: pieces, stock and cost per piece follow what came out', async () => {
  const beef = await item('Daging', { stock: 10000, costPrice: 120000 })
  const flour = await item('Tepung', { stock: 5000, costPrice: 14000 })
  const ball = await piece('Bakso')

  // Day 1: 10 kg beef + 1,5 kg flour + Rp50.000 grinding → 140 pieces.
  const one = await processed([[beef, 10000], [flour, 1500]], [[ball, 140]], {
    extraCosts: [{ name: 'Giling', amount: 50000 }]
  })
  expect(one).toMatchObject({
    materialCost: 1221000,
    extraCost: 50000,
    totalCost: 1271000,
    mainQty: 10,
    mainUnit: 'kg',
    yieldPerUnit: 14
  })
  expect(one.costPerPiece).toBeCloseTo(1271000 / 140, 7)
  expect(await stockOf(beef)).toBe(0)
  expect(await stockOf(flour)).toBe(3500)
  expect(await stockOf(ball)).toBe(140)
  // Rp9.078,57: the stored price is whole rupiah, the cost is not.
  expect((await db.ingredient.findByPk(ball.id)).costPrice).toBe(9079)
  expect(await costOf(ball)).toBeCloseTo(1271000 / 140, 7)

  // Day 2: the same 10 kg only makes 100, on top of the 140.
  await db.ingredient.update({ stock: 22000 }, { where: { id: beef.id } })
  await processed([[beef, 10000]], [[ball, 100]])
  expect(await stockOf(ball)).toBe(240)
  expect(await costOf(ball)).toBeCloseTo((1271000 + 1200000) / 240, 6)

  // Day 3: 12 kg makes 125 good pieces and 5 that broke.
  const three = await processed([[beef, 12000]], [[ball, 125, { rejectQty: 5 }]])
  expect(three.rejectQty).toBe(5)
  expect(three.costPerPiece).toBe(1440000 / 125)
  expect(await stockOf(ball)).toBe(365)
  // Not one rupiah lost: pieces in stock × cost = everything spent.
  expect(365 * (await costOf(ball))).toBeCloseTo(1271000 + 1200000 + 1440000, 3)

  const list = await call('get', '?limit=2')
  expect(list.body.pagination).toMatchObject({ total: 3, totalPages: 2 })
  const group = list.body.summary.find((g) => g.mainIngredientId === beef.id)
  expect(group).toMatchObject({
    runs: 3,
    mainQty: 32,
    goodQty: 365,
    rejectQty: 5,
    minYield: 10,
    maxYield: 14
  })
  expect(group.avgYield).toBeCloseTo(365 / 32, 4)
  expect(group.costPerPiece).toBeCloseTo(3911000 / 365, 6)
})

test('beef bought at another price every day: receipt, processing and menu agree', async () => {
  const beef = await item('Daging')
  const noodle = await item('Mie', { stock: 10000, costPrice: 20000 })
  const ball = await piece('Bakso')
  await receive(beef, 10, 121000)
  await receive(beef, 2, 133000)
  // (10 × 121.000 + 2 × 133.000) ÷ 12 = Rp123.000 per kg
  expect(await costOf(beef)).toBeCloseTo(123, 8)
  const first = await processed([[beef, 12000]], [[ball, 150]])

  const category = await db.category.create({ name: `OLH_${SUFFIX}` })
  const product = await db.product.create({
    nameProduct: `Bakso isi 5 ${SUFFIX}`,
    category: category.id,
    price: 65000,
    inventoryMode: 'make_to_order'
  })
  const bom = await db.bom_header.create({
    store: world.store.id,
    productId: product.id,
    totalQty: 1,
    status: 'active'
  })
  await db.bom_line.bulkCreate([
    { bomHeaderId: bom.id, ingredientId: ball.id, qty: 5, unit: 'butir' },
    { bomHeaderId: bom.id, ingredientId: noodle.id, qty: 100, unit: 'gram' }
  ])
  // 5 × Rp9.840 + 100 g × Rp20
  const costs = await resolveProductUnitCosts([product.id], world.store.id)
  expect(costs.get(product.id)).toBe(51200)

  const unrelated = await processed([[noodle, 1000]], [[await piece('Lain'), 7]])
  expect((await call('get', `/${unrelated.id}`)).body.data.menus).toEqual([])
  expect((await call('get', `/${first.id}`)).body.data.menus).toEqual([
    expect.objectContaining({ productId: product.id, price: 65000, hpp: 51200, profit: 13800 })
  ])
})

test('one batch into big and small pieces: the cost follows their size', async () => {
  const beef = await item('Daging', { stock: 10000, costPrice: 100000 })
  const big = await piece('Besar')
  const small = await piece('Kecil')
  await processed(
    [[beef, 10000]],
    [
      [big, 50, { weight: 100 }],
      [small, 200, { weight: 25 }]
    ]
  )
  expect(await costOf(big)).toBe(10000)
  expect(await costOf(small)).toBe(2500)
})

test('the parts of a split always add up to the total', () => {
  const parts = splitCost(1000000, [
    { qty: 7, weight: 3 },
    { qty: 11, weight: 1.7 },
    { qty: 13, weight: 1 }
  ])
  expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(1000000, 7)
})

test('a processed ingredient can be processed again', async () => {
  const beef = await item('Daging', { stock: 3000, costPrice: 100000 })
  const dough = await item('Adonan')
  const ball = await piece('Bakso')
  await processed([[beef, 3000]], [[dough, 3500]])
  await processed([[dough, 1750.5]], [[ball, 40]])
  expect(await stockOf(dough)).toBe(1749.5)
  expect(await costOf(ball)).toBeCloseTo((300000 * 1750.5) / 3500 / 40, 5)
})

describe('refusals leave everything as it was', () => {
  let beef
  let ball
  beforeEach(async () => {
    beef = await item('Daging', { stock: 5000, costPrice: 120000 })
    ball = await piece('Bakso')
  })
  afterEach(async () => {
    expect(await stockOf(beef)).toBe(5000)
    expect(await stockOf(ball)).toBe(0)
  })

  test('not enough beef', async () => {
    const res = await run([[beef, 5000.5]], [[ball, 10]])
    expect([res.status, res.body.code]).toEqual([409, 'INGREDIENT_STOCK_CONFLICT'])
  })

  test.each([
    ['half a meatball', { qty: 10.5 }],
    ['nothing came out', { qty: 0 }],
    ['a date in the future', { qty: 10, processDate: '2999-01-01' }]
  ])('%s', async (_, { qty, ...extra }) => {
    expect((await run([[beef, 1000]], [[ball, qty]], extra)).status).toBe(400)
  })

  test('the same ingredient in and out', async () => {
    expect((await run([[beef, 1000]], [[beef, 900]])).status).toBe(400)
  })

  test('an ingredient of another business', async () => {
    const theirs = await item('Daging', { stock: 1000, costPrice: 1000 }, world.foreign.store)
    expect((await run([[theirs, 100]], [[ball, 10]])).status).toBe(404)
  })

  test('a material without a price', async () => {
    const water = await item('Air', { stock: 1000 })
    const res = await run([[beef, 1000], [water, 10]], [[ball, 10]])
    expect([res.status, res.body.code]).toEqual([409, 'INGREDIENT_COST_MISSING'])
    expect(res.body.ingredients).toEqual([{ id: water.id, name: water.name }])
  })
})

test('a free material is accepted once it is said to be free', async () => {
  const beef = await item('Daging', { stock: 1000, costPrice: 120000 })
  const water = await item('Air', { stock: 1000 })
  const ball = await piece('Bakso')
  await processed([[beef, 1000], [water, 10]], [[ball, 10]], { allowMissingCost: true })
  expect(await costOf(ball)).toBe(12000)
})

test('the same request twice, even at once, is one run', async () => {
  const beef = await item('Daging', { stock: 10000, costPrice: 120000 })
  const ball = await piece('Bakso')
  const send = (qty = 14) =>
    run([[beef, 1000]], [[ball, qty]], { idempotencyKey: `olh-${SUFFIX}` })
  const results = await Promise.all([send(), send(), send()])
  expect(new Set(results.map((r) => r.body.data?.id)).size).toBe(1)
  expect(await stockOf(ball)).toBe(14)
  expect((await send(15)).status).toBe(409)
})

test('two runs at once never use the same beef', async () => {
  const beef = await item('Daging', { stock: 1000, costPrice: 120000 })
  const ball = await piece('Bakso')
  const results = await Promise.all([1, 2, 3].map(() => run([[beef, 1000]], [[ball, 14]])))
  expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409])
  expect([await stockOf(beef), await stockOf(ball)]).toEqual([0, 14])
})

test('cancelling restores stock, cost and books; not after a piece was used', async () => {
  const beef = await item('Daging', { stock: 10000, costPrice: 120000 })
  const ball = await piece('Bakso', { stock: 20, costPrice: 9000 })
  const wrong = await processed([[beef, 10000]], [[ball, 104]], {
    extraCosts: [{ name: 'Gas', amount: 30000 }]
  })
  const entry = (sourceType) =>
    db.journal_entry.findOne({
      where: { store: world.store.id, sourceType, referenceId: wrong.id }
    })
  expect(Number((await entry('ingredient_processing')).totalDebit)).toBe(30000)

  const cancelled = await call('post', `/${wrong.id}/cancel`, { reason: 'salah hitung' })
  expect(cancelled.body.data).toMatchObject({ status: 'cancelled', cancelReason: 'salah hitung' })
  expect([await stockOf(beef), await stockOf(ball)]).toEqual([10000, 20])
  expect([await costOf(beef), await costOf(ball)]).toEqual([120, 9000])
  expect(Number((await entry('ingredient_processing_reversal')).totalDebit)).toBe(30000)
  const twice = await call('post', `/${wrong.id}/cancel`, { reason: 'lagi' })
  expect(twice.body.code).toBe('INVALID_STATE')

  const right = await processed([[beef, 10000]], [[ball, 140]])
  await request(app)
    .put(`/ingredient/adjust-stock/${ball.id}`)
    .set('Authorization', `Bearer ${world.token}`)
    .send({ type: 'subtract', quantity: 5 })
    .expect(200)
  const refused = await call('post', `/${right.id}/cancel`, { reason: 'telat' })
  expect([refused.status, refused.body.code]).toEqual([409, 'PROCESSING_OUTPUT_USED'])
  expect(await stockOf(ball)).toBe(155)
})

test('a price typed by hand replaces the calculated one', async () => {
  const beef = await item('Daging', { stock: 1000, costPrice: 100000 })
  const ball = await piece('Bakso')
  await processed([[beef, 1000]], [[ball, 7]])
  await db.ingredient.update({ costPrice: 15000 }, { where: { id: ball.id } })
  expect(await costOf(ball)).toBe(15000)
})

test('another business sees and cancels nothing', async () => {
  const beef = await item('Daging', { stock: 1000, costPrice: 100000 })
  const mine = await processed([[beef, 1000]], [[await piece('Bakso'), 7]])
  const { token } = world.foreign
  expect((await call('get', `/${mine.id}`, null, token)).status).toBe(404)
  expect((await call('get', '', null, token)).body.data).toEqual([])
  expect((await call('post', `/${mine.id}/cancel`, { reason: 'x' }, token)).status).toBe(404)
})
