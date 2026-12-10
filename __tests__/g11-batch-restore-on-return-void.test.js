process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { Op } = require('sequelize')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// G-11 (register P2, finding S-1, DR-18): a sale consumes FIFO batches but a
// return/void only restored on-hand stock, leaving product_batch_stock behind
// product_store_stock forever. DR-18 accepts either keeping the batch ledger
// consistent or recording an explicit *unbatched restock*. A return/void does
// not know which source batch the sale consumed, so the restored units are
// recorded as their own "unbatched restock" lot: the batch ledger total again
// equals the outlet stock and the units stay FIFO-consumable.

const unique = (prefix) =>
  `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

let store = null
let category = null
let adminToken = null
let adminUser = null
const productIds = []

async function makeProduct({ stock = 50, batchQty = null, unitCost = 5000, costPrice = null } = {}) {
  const p = await db.product.create({
    nameProduct: unique('G11_PROD'),
    category: category.id,
    price: 12000,
    stock,
    ...(costPrice != null ? { costPrice } : {})
  })
  await db.product_store_stock.create({ product: p.id, store: store.id, stock })
  if (batchQty) {
    const batch = await db.product_batch.create({
      product: p.id,
      batchCode: unique('G11_BATCH'),
      expiryDate: '2099-12-31',
      qty: batchQty,
      store: store.id,
      status: 'active',
      received_date: '2026-01-01',
      received_quantity: batchQty,
      cost_per_unit: unitCost
    })
    await db.product_batch_stock.create({
      batch: batch.id,
      store: store.id,
      quantity: batchQty,
      unit_cost: unitCost
    })
  }
  productIds.push(p.id)
  return p
}

async function sell(productId, qty) {
  const res = await request(app)
    .post('/order/create')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(
      withIdempotencyKey({
        store: store.id,
        items: [{ product: productId, quantity: qty, productName: 'g11' }],
        paymentMethod: 'cash',
        cashierName: 'G11 Cashier',
        idempotencyKey: unique('g11sell')
      })
    )
  if (res.status !== 201) {
    throw new Error('sale setup failed: ' + JSON.stringify(res.body))
  }
  return res.body.data
}

async function returnAndApprove(order, items, extra = {}) {
  const created = await request(app)
    .post(`/pos/order/${order.id}/return`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ items, reason: 'g11 batch', idempotencyKey: unique('g11ret'), ...extra })
  if (![200, 201].includes(created.status)) {
    throw new Error('return setup failed: ' + JSON.stringify(created.body))
  }
  const retId = created.body.data.id
  const approved = await request(app)
    .patch(`/sales-return/approve/${retId}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id: retId })
  return { retId, approved }
}

async function voidOrder(order) {
  return request(app)
    .put('/order/update-status')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id: order.id, status: 'void', store: store.id, reason: 'g11 void' })
}

async function storeStock(productId) {
  const row = await db.product_store_stock.findOne({
    where: { product: productId, store: store.id }
  })
  return row ? Number(row.stock) : 0
}

async function batchLots(productId) {
  return db.product_batch.findAll({
    where: { product: productId, store: store.id },
    order: [['id', 'ASC']]
  })
}

async function batchTotal(productId) {
  const lots = await batchLots(productId)
  if (!lots.length) return 0
  const rows = await db.product_batch_stock.findAll({
    where: { store: store.id, batch: { [Op.in]: lots.map((l) => l.id) } }
  })
  return rows.reduce((sum, r) => sum + Number(r.quantity), 0)
}

const isUnbatchedRestock = (lot) => /unbatched restock/i.test(String(lot.notes || ''))

// The restock lot's cost as both the batch and its per-store stock row carry it.
async function restockCost(productId) {
  const [lot] = (await batchLots(productId)).filter(isUnbatchedRestock)
  const stockRow = await db.product_batch_stock.findOne({
    where: { batch: lot.id, store: store.id }
  })
  return { lot: Number(lot.cost_per_unit), stock: Number(stockRow.unit_cost) }
}

beforeAll(async () => {
  store = await db.location.create(
    await withTestTenant({ name: unique('G11_STORE'), status: 'active' })
  )
  await db.taxConfig.destroy({ where: { store: store.id }, force: true })
  await db.taxConfig.create({
    name: unique('G11_PPN'),
    rate: 11,
    type: 'ppn',
    status: 'active',
    store: store.id
  })
  category = await db.category.create({ name: unique('G11_CAT') })

  adminUser = await db.user.create({
    userName: unique('admin_g11'),
    email: `${unique('admin_g11')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  adminToken = await signSessionToken(
    { id: adminUser.id, userName: adminUser.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  await db.cashRegister.create({
    store: store.id,
    user: adminUser.id,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
})

afterAll(async () => {
  await db.cashRegister.destroy({ where: { store: store?.id }, force: true })
  await db.taxConfig.destroy({ where: { store: store?.id }, force: true })
  await db.stock_history.destroy({ where: { store: store?.id }, force: true })
  await db.transaction.destroy({ where: {}, force: true })
  await db.sales_return_item.destroy({ where: {}, force: true })
  await db.sales_return.destroy({ where: { store: store?.id }, force: true })
  await db.order_item.destroy({ where: {}, force: true })
  await db.order_status.destroy({ where: {}, force: true })
  await db.order.destroy({ where: { store: store?.id }, force: true })
  await db.best_selling.destroy({ where: { store: store?.id }, force: true })
  if (productIds.length) {
    const lots = await db.product_batch.findAll({
      where: { product: { [Op.in]: productIds } },
      attributes: ['id']
    })
    if (lots.length) {
      await db.product_batch_stock.destroy({
        where: { batch: { [Op.in]: lots.map((l) => l.id) } },
        force: true
      })
    }
    await db.product_batch.destroy({
      where: { product: { [Op.in]: productIds } },
      force: true
    })
  }
  await db.product_store_stock.destroy({ where: { store: store?.id }, force: true })
  await db.product.destroy({ where: { id: { [Op.in]: productIds } }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.user.destroy({ where: { store: store?.id }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

describe('G-11 FIFO batch restoration on return/void', () => {
  test('return approval restores the batch ledger as an unbatched restock lot', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50 })
    const order = await sell(product.id, 3)
    expect(await storeStock(product.id)).toBe(47)
    expect(await batchTotal(product.id)).toBe(47)

    const { approved } = await returnAndApprove(order, [
      { productId: product.id, orderItemId: order.items[0].id, qty: 3 }
    ])
    expect(approved.status).toBe(200)

    expect(await storeStock(product.id)).toBe(50)
    expect(await batchTotal(product.id)).toBe(50)

    const lots = await batchLots(product.id)
    const restock = lots.filter(isUnbatchedRestock)
    expect(restock).toHaveLength(1)
    expect(Number(restock[0].qty)).toBe(3)
  })

  test('void restores the batch ledger as an unbatched restock lot', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50 })
    const order = await sell(product.id, 2)
    expect(await batchTotal(product.id)).toBe(48)

    const voided = await voidOrder(order)
    expect(voided.status).toBe(200)

    expect(await storeStock(product.id)).toBe(50)
    expect(await batchTotal(product.id)).toBe(50)
    const restock = (await batchLots(product.id)).filter(isUnbatchedRestock)
    expect(restock).toHaveLength(1)
    expect(Number(restock[0].qty)).toBe(2)
  })

  test('partial returns restore exactly the returned quantity, never over-restore', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50 })
    const order = await sell(product.id, 3)
    expect(await batchTotal(product.id)).toBe(47)

    const first = await returnAndApprove(order, [
      { productId: product.id, orderItemId: order.items[0].id, qty: 2 }
    ])
    expect(first.approved.status).toBe(200)
    expect(await storeStock(product.id)).toBe(49)
    expect(await batchTotal(product.id)).toBe(49)

    const second = await returnAndApprove(order, [
      { productId: product.id, orderItemId: order.items[0].id, qty: 1 }
    ])
    expect(second.approved.status).toBe(200)
    expect(await storeStock(product.id)).toBe(50)
    expect(await batchTotal(product.id)).toBe(50)
  })

  test('a refund-only return (restock off) leaves the batch ledger untouched', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50 })
    const order = await sell(product.id, 2)
    expect(await batchTotal(product.id)).toBe(48)

    const { approved } = await returnAndApprove(
      order,
      [{ productId: product.id, orderItemId: order.items[0].id, qty: 2 }],
      { restock: false }
    )
    expect(approved.status).toBe(200)
    expect(await storeStock(product.id)).toBe(48)
    expect(await batchTotal(product.id)).toBe(48)
    expect((await batchLots(product.id)).filter(isUnbatchedRestock)).toHaveLength(0)
  })

  test('a product that was never batch-tracked gets no synthetic lot', async () => {
    const product = await makeProduct({ stock: 50 })
    const order = await sell(product.id, 2)
    expect(await batchTotal(product.id)).toBe(0)

    const { approved } = await returnAndApprove(order, [
      { productId: product.id, orderItemId: order.items[0].id, qty: 2 }
    ])
    expect(approved.status).toBe(200)
    expect(await storeStock(product.id)).toBe(50)
    expect(await batchTotal(product.id)).toBe(0)
    expect((await batchLots(product.id)).filter(isUnbatchedRestock)).toHaveLength(0)
  })

  // Review 2026-12-10: the restock lot used to carry cost 0, so inventory
  // valuation (inventoryService.calculateValuation) and the average cost
  // dropped after every return/void. A stocked product's sale is costed at
  // product.costPrice (itemCostService.resolveProductUnitCosts), so the
  // units come back at that same cost.
  test('the restock lot carries the product cost price, not zero (return)', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50, unitCost: 5000, costPrice: 4200 })
    const order = await sell(product.id, 3)
    const { approved } = await returnAndApprove(order, [
      { productId: product.id, orderItemId: order.items[0].id, qty: 3 }
    ])
    expect(approved.status).toBe(200)
    expect(await restockCost(product.id)).toEqual({ lot: 4200, stock: 4200 })
  })

  test('the restock lot carries the product cost price, not zero (void)', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50, unitCost: 5000, costPrice: 4200 })
    const order = await sell(product.id, 2)
    const voided = await voidOrder(order)
    expect(voided.status).toBe(200)
    expect(await restockCost(product.id)).toEqual({ lot: 4200, stock: 4200 })
  })

  test('without a cost price the restock lot takes the latest received lot cost', async () => {
    const product = await makeProduct({ stock: 50, batchQty: 50, unitCost: 5000 })
    const order = await sell(product.id, 2)
    const { approved } = await returnAndApprove(order, [
      { productId: product.id, orderItemId: order.items[0].id, qty: 2 }
    ])
    expect(approved.status).toBe(200)
    expect(await restockCost(product.id)).toEqual({ lot: 5000, stock: 5000 })
  })
})
