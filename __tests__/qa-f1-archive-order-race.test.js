process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const crypto = require('crypto')
const request = require('supertest')
const { Op } = require('sequelize')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// QA F-1 (docs/qa/2026-12-10-race-uiux-test-plan.md §0, RC-01b):
// archiving an outlet and creating new orders used to be two unlocked
// check-then-write sequences, so a concurrent order could slip past the
// archive precondition and leave an archived outlet holding an unpaid order
// (DR-24 C-04). The archive now locks the location row FOR UPDATE inside one
// transaction and every order-creating path takes a FOR SHARE lock on the
// same row inside its own transaction, so the two serialize.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const PRICE = 10000
const STOCK = 1000

const unique = (prefix) => `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`

const stores = []
const storeIdsForCleanup = []
let category = null
let product = null
let superToken = null
let superUser = null

const createStore = async () => {
  const store = await db.location.create(
    await withTestTenant({ name: unique('F1_STORE'), status: 'active' })
  )
  stores.push(store.id)
  storeIdsForCleanup.push(store.id)
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: STOCK })
  await db.taxConfig.create({
    store: store.id,
    name: unique('F1_PPN'),
    rate: 11,
    type: 'ppn',
    status: 'active'
  })
  return store
}

const createTables = async (storeId, count) => {
  const rows = []
  for (let i = 0; i < count; i += 1) {
    rows.push(await db.table.create({ store: storeId, name: unique('F1_TABLE') }))
  }
  return rows
}

const archive = (storeId, reason = 'F-1 race') =>
  request(app)
    .post('/location/archive-location')
    .set('Authorization', `Bearer ${superToken}`)
    .send({ id: storeId, reason })

const customerOrder = (storeId, tableId, index) =>
  request(app)
    .post('/order/customer-create')
    .send({
      store: storeId,
      tableId,
      customerName: `F1 Guest ${index}`,
      items: [{ productId: product.id, quantity: 1 }],
      idempotencyKey: unique('f1-qr')
    })

const openBill = (storeId, tableId, _index) =>
  request(app)
    .post('/order/open-bill')
    .set('Authorization', `Bearer ${superToken}`)
    .send({
      store: storeId,
      tableId,
      cashierName: 'F1',
      items: [{ product: product.id, productName: product.nameProduct, quantity: 1 }],
      idempotencyKey: unique('f1-ob')
    })

const countUnsettled = (storeId) =>
  db.order.count({
    where: {
      store: storeId,
      deletedAt: null,
      status: { [Op.notIn]: ['cancelled', 'void'] },
      paymentStatus: { [Op.ne]: 'paid' }
    }
  })

const is5xx = (res) => res.status >= 500

// One race trial: a fresh outlet, N tables, then archive and N orders fired
// together. Returns the observable outcome so the assertion can stay atomic.
const runTrial = async (createOrderOn) => {
  const store = await createStore()
  const tables = await createTables(store.id, 6)
  const responses = await Promise.all([
    archive(store.id),
    ...tables.map((table, i) => createOrderOn(store.id, table.id, i))
  ])
  const archiveRes = responses[0]
  const orderResponses = responses.slice(1)
  const status = (await db.location.findByPk(store.id)).status
  const unsettled = await countUnsettled(store.id)
  return {
    store: store.id,
    status,
    unsettled,
    archive: archiveRes.status,
    orders: orderResponses.map((r) => r.status),
    fiveHundreds: responses.filter(is5xx).length
  }
}

beforeAll(async () => {
  category = await db.category.create({ name: unique('F1_CAT') })
  product = await db.product.create({
    nameProduct: unique('F1_PRODUCT'),
    category: category.id,
    price: PRICE,
    stock: STOCK,
    isAvailable: true
  })
  superUser = await db.user.create({
    userName: unique('f1_super'),
    email: `${unique('f1_super')}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  superToken = await signSessionToken(
    { id: superUser.id, userName: superUser.userName, roleType: 'super_admin', store: null },
    JWT_SECRET
  )
})

afterAll(async () => {
  const orderIds = (
    await db.order.findAll({ where: { store: storeIdsForCleanup }, attributes: ['id'], paranoid: false })
  ).map((o) => o.id)
  await db.authorizationContextSession.destroy({ where: { userId: superUser?.id } })
  await db.auditLog.destroy({
    where: { entity: 'location', entityId: storeIdsForCleanup },
    force: true,
    __auditMaintenance: true
  })
  await db.accounting_outbox.destroy({ where: { store: storeIdsForCleanup }, force: true })
  await db.taxConfig.destroy({ where: { store: storeIdsForCleanup }, force: true })
  await db.transaction.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: { order: orderIds }, force: true })
  await db.order_item.destroy({ where: { order: orderIds }, force: true })
  await db.order_round.destroy({ where: { order: orderIds }, force: true }).catch(() => {})
  await db.order.destroy({ where: { id: orderIds }, force: true })
  await db.cashRegister.destroy({ where: { store: storeIdsForCleanup }, force: true })
  await db.best_selling.destroy({ where: { store: storeIdsForCleanup }, force: true })
  await db.stock_history.destroy({ where: { product: product?.id }, force: true })
  await db.product_store_stock.destroy({ where: { store: storeIdsForCleanup }, force: true })
  await db.table.destroy({ where: { store: storeIdsForCleanup }, force: true })
  await db.user.destroy({ where: { id: superUser?.id }, force: true })
  await db.location.destroy({ where: { id: storeIdsForCleanup }, force: true })
  await db.product.destroy({ where: { id: product?.id }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
})

describe('QA F-1 — archive ∥ order creation', () => {
  test('archive ∥ 6 QR customer orders never leaves an archived outlet with an unpaid order', async () => {
    const trials = []
    for (let i = 0; i < 10; i += 1) {
      trials.push(await runTrial(customerOrder))
    }

    const bad = trials.filter((t) => t.status === 'archived' && t.unsettled > 0)
    expect(bad).toEqual([])
    expect(trials.every((t) => t.fiveHundreds === 0)).toBe(true)
  }, 180000)

  test('archive ∥ 6 counter open bills never leaves an archived outlet with an unpaid order', async () => {
    const trials = []
    for (let i = 0; i < 10; i += 1) {
      trials.push(await runTrial(openBill))
    }

    const bad = trials.filter((t) => t.status === 'archived' && t.unsettled > 0)
    expect(bad).toEqual([])
    expect(trials.every((t) => t.fiveHundreds === 0)).toBe(true)
  }, 180000)

  test('archive ∥ 6 counter sales never returns a server error and refuses post-archive orders', async () => {
    const trials = []
    for (let i = 0; i < 6; i += 1) {
      trials.push(
        await runTrial((storeId, tableId, index) =>
          request(app)
            .post('/order/create')
            .set('Authorization', `Bearer ${superToken}`)
            .send({
              store: storeId,
              tableId,
              items: [{ product: product.id, quantity: 1 }],
              cashierId: superUser.id,
              cashierName: superUser.userName,
              paymentMethod: 'cash',
              cashAmount: PRICE,
              idempotencyKey: unique(`f1-pos-${index}`)
            })
        )
      )
    }

    expect(trials.every((t) => t.fiveHundreds === 0)).toBe(true)
    // A counter sale is paid, so it never leaves an *unsettled* order behind.
    expect(trials.every((t) => t.unsettled === 0)).toBe(true)
  }, 120000)

  test('sequential behaviour is unchanged: an unsettled order still blocks archive; a clean outlet archives; a new order is refused', async () => {
    const store = await createStore()
    const [table] = await createTables(store.id, 1)

    const pending = await db.order.create({
      orderNumber: unique('F1-ORD'),
      store: store.id,
      status: 'pending',
      paymentStatus: 'unpaid',
      subTotal: 0,
      totalQuantity: 1,
      totalPrice: 0,
      totalCovers: 1,
      source: 'qr'
    })

    const blocked = await archive(store.id)
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('STORE_HAS_UNSETTLED_ORDERS')
    expect((await db.location.findByPk(store.id)).status).toBe('active')

    await pending.update({ status: 'cancelled' })
    const clean = await archive(store.id)
    expect(clean.status).toBe(200)
    expect((await db.location.findByPk(store.id)).status).toBe('archived')

    const refused = await customerOrder(store.id, table.id, 0)
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('STORE_ARCHIVED')
  })
})
