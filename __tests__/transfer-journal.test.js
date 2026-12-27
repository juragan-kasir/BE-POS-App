process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')

// Every outlet has its own books. Sending goods must move their value along,
// or the kitchen's Inventory keeps goods it no longer has and the branch's
// goes below zero with every sale.

const S = Date.now()
let kitchen, branch, token, category

const act = (method, url, body) =>
  request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body)
const tea = (stock, perMl) =>
  db.ingredient.create({
    store: kitchen.id, name: `Teh ${S} ${Math.random()}`, status: 'active',
    unit: 'liter', baseUnit: 'ml', conversionFactor: 1000, stock, costPrice: perMl * 1000, exactBaseCost: perMl
  })
const send = async (items) => {
  const res = await act('post', '/pos/transfer', { fromStore: kitchen.id, toStore: branch.id, items })
  expect(res.status).toBe(201)
  return res.body.data
}
// Balance per account of one transfer's entries in one outlet.
const books = async (store, transferId) => {
  const rows = await db.sequelize.query(
    `SELECT a.code, SUM(l.debit - l.credit)::float AS net
       FROM journal_entry e
       JOIN journal_entry_line l ON l."journalEntry" = e.id
       JOIN account a ON a.id = l.account
      WHERE e.store = :store AND e."referenceId" = :transferId AND e."sourceType" LIKE 'stock_transfer%'
      GROUP BY a.code`,
    { replacements: { store: store.id, transferId }, type: db.Sequelize.QueryTypes.SELECT }
  )
  return Object.fromEntries(rows.map((r) => [r.code, r.net]))
}

beforeAll(async () => {
  kitchen = await db.location.create(await withTestTenant({ name: `TJ_K_${S}`, status: 'active' }))
  branch = await db.location.create(await withTestTenant({ name: `TJ_B_${S}`, status: 'active' }))
  category = await db.category.create({ name: `tj-${S}`, status: 'active' })
  const user = await db.user.create({
    userName: `tj_${S}`, roleType: 'super_admin', userType: 'admin', store: kitchen.id, status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'super_admin', store: kitchen.id },
    process.env.JWT_SECRET_KEY || 'secret-key-user'
  )
})

test('the value leaves the kitchen when sent and enters the branch when received', async () => {
  const jahe = await tea(10000, 8.3)
  const sent = await send([{ ingredientId: jahe.id, qty: 5, unit: 'liter' }])
  expect(await books(kitchen, sent.id)).toEqual({ 1200: -41500, 1290: 41500 })
  expect(await books(branch, sent.id)).toEqual({})

  // A new purchase price in between changes nothing about these goods.
  await jahe.update({ costPrice: 20000, exactBaseCost: 20 })
  expect((await act('put', `/pos/transfer/${sent.id}/receive`)).status).toBe(200)
  expect(await books(branch, sent.id)).toEqual({ 1200: 41500, 1290: -41500 })

  expect((await act('put', `/pos/transfer/${sent.id}/receive`)).status).toBe(400)
  expect(await books(branch, sent.id)).toEqual({ 1200: 41500, 1290: -41500 })
})

test('a cancelled delivery puts the value back, the branch has no entry', async () => {
  const jahe = await tea(10000, 8)
  const sent = await send([{ ingredientId: jahe.id, qty: 4000, unit: 'ml' }])
  expect((await act('put', `/pos/transfer/${sent.id}/cancel`)).status).toBe(200)
  expect(await books(kitchen, sent.id)).toEqual({ 1200: 0, 1290: 0 })
  expect(await books(branch, sent.id)).toEqual({})
})

test('products travel at their cost too', async () => {
  const product = await db.product.create({
    nameProduct: `Kerupuk ${S}`, category: category.id, price: 3000, costPrice: 1500, stock: 40, status: 'active', store: [kitchen.id]
  })
  await db.product_store.create({ product: product.id, store: kitchen.id })
  await db.product_store_stock.create({ product: product.id, store: kitchen.id, stock: 40 })
  const sent = await send([{ productId: product.id, qty: 10, unit: 'pcs' }])
  expect(await books(kitchen, sent.id)).toEqual({ 1200: -15000, 1290: 15000 })
  expect((await act('put', `/pos/transfer/${sent.id}/receive`)).status).toBe(200)
  expect(await books(branch, sent.id)).toEqual({ 1200: 15000, 1290: -15000 })
})

test('goods without a known cost book nothing', async () => {
  const jahe = await tea(1000, 0)
  const sent = await send([{ ingredientId: jahe.id, qty: 500, unit: 'ml' }])
  expect((await act('put', `/pos/transfer/${sent.id}/receive`)).status).toBe(200)
  expect(await books(kitchen, sent.id)).toEqual({})
  expect(await books(branch, sent.id)).toEqual({})
})
