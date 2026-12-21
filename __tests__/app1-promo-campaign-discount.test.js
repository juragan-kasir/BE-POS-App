'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// APP-1 (2026-12-22): a promo created by the Retail app saves the discount on
// the campaign fields (`discountType`/`discountValue`/`maxDiscount`) with no
// `rewards` row. Checkout only looked at `rewards[0]`, so the campaign was
// stored as active and listed, but every sale was charged in full.
const request = require('supertest')
const { Op } = require('sequelize')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const DAY = 86400000
const Price = 100000
const uniq = (prefix) => `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

let store
let category
let product
let table
let admin
let token
let cashRegister
let campaignIds = []

const auth = () => ({ Authorization: `Bearer ${token}` })

const createCampaign = async (overrides = {}) => {
  const body = {
    store: store.id,
    name: uniq('APP1_PROMO'),
    type: 'automatic',
    status: 'active',
    discountType: 'percentage',
    discountValue: 10,
    startDate: new Date(Date.now() - DAY).toISOString(),
    endDate: new Date(Date.now() + DAY).toISOString(),
    priority: 999,
    ...overrides
  }
  const res = await request(app).post('/promo/campaigns').set(auth()).send(body)
  expect(res.status).toBe(201)
  campaignIds.push(res.body.data.id)
  return res.body.data
}

const quote = () =>
  request(app)
    .post('/order/quote')
    .set(auth())
    .send({ store: store.id, items: [{ product: product.id, quantity: 1 }] })

const customerQuote = () =>
  request(app)
    .post('/order/customer-quote')
    .send({ store: store.id, items: [{ productId: product.id, quantity: 1 }] })

const applyPromo = () =>
  request(app)
    .post('/promo/apply')
    .set(auth())
    .send({ store: store.id, subtotal: Price, cartItems: [] })

const cleanOrders = async () => {
  const orderIds = await db.order
    .findAll({ where: { store: store.id }, attributes: ['id'], raw: true })
    .then((rows) => rows.map((r) => r.id))
  if (!orderIds.length) return
  await db.stock_history.destroy({ where: { referenceId: { [Op.in]: orderIds } }, force: true })
  await db.order_item.destroy({ where: { order: { [Op.in]: orderIds } }, force: true })
  await db.transaction.destroy({ where: { order: { [Op.in]: orderIds } }, force: true })
  await db.order_status.destroy({ where: { order: { [Op.in]: orderIds } }, force: true })
  await db.promo_usage.destroy({ where: { orderId: { [Op.in]: orderIds } }, force: true })
  await db.order.destroy({ where: { store: store.id }, force: true })
}

const cleanCampaigns = async () => {
  if (!campaignIds.length) return
  await db.promo_usage.destroy({ where: { campaignId: { [Op.in]: campaignIds } }, force: true })
  await db.promo_reward.destroy({ where: { campaignId: { [Op.in]: campaignIds } }, force: true })
  await db.promo_rule.destroy({ where: { campaignId: { [Op.in]: campaignIds } }, force: true })
  await db.promo_campaign.destroy({ where: { id: { [Op.in]: campaignIds } }, force: true })
  campaignIds = []
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: uniq('APP1_STORE'), status: 'active' }))
  category = await db.category.create({ name: uniq('APP1_CAT') })
  product = await db.product.create({
    nameProduct: uniq('APP1_PRODUCT'),
    category: category.id,
    price: Price,
    stock: 1000
  })
  await db.product_store_stock.create({ product: product.id, store: store.id, stock: 1000 })
  await db.taxConfig.create({
    name: uniq('APP1_PPN'),
    rate: 11,
    type: 'ppn',
    status: 'active',
    store: store.id
  })
  table = await db.table.create({ store: store.id, name: uniq('APP1_TABLE'), capacity: 4 })
  admin = await db.user.create({
    userName: uniq('app1_admin'),
    email: `${uniq('app1_admin')}@test.com`,
    fullName: 'APP1 Admin',
    roleType: 'admin',
    userType: 'admin',
    status: 'active',
    store: store.id
  })
  token = await signSessionToken(
    { id: admin.id, userName: admin.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  cashRegister = await db.cashRegister.create({
    store: store.id,
    user: admin.id,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
}, 60000)

beforeEach(async () => {
  await cleanOrders()
  await cleanCampaigns()
})

afterAll(async () => {
  await cleanOrders()
  await cleanCampaigns()
  await db.best_selling.destroy({ where: { store: store.id }, force: true })
  await db.taxConfig.destroy({ where: { store: store.id }, force: true })
  await db.table.destroy({ where: { id: table.id }, force: true })
  await db.product_store_stock.destroy({ where: { product: product.id }, force: true })
  await db.product.destroy({ where: { id: product.id }, force: true })
  await db.category.destroy({ where: { id: category.id }, force: true })
  await db.cashRegister.destroy({ where: { id: cashRegister.id }, force: true })
  await db.user.destroy({ where: { id: admin.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
}, 60000)

describe('APP-1 — campaign-level discount without a reward', () => {
  test('the Retail body (percentage 10, no rewards) discounts quote, order, customer quote and apply', async () => {
    const campaign = await createCampaign({ discountType: 'percentage', discountValue: 10 })

    const quoted = await quote()
    expect(quoted.status).toBe(200)
    expect(quoted.body.data).toMatchObject({
      subTotal: Price,
      discountAmount: 10000,
      discountSource: 'campaign',
      taxAmount: 9900,
      totalPrice: 99900
    })

    const dinerQuote = await customerQuote()
    expect(dinerQuote.status).toBe(200)
    expect(dinerQuote.body.data).toMatchObject({
      subTotal: Price,
      discountAmount: 10000,
      taxAmount: 9900,
      totalPrice: 99900
    })
    expect(dinerQuote.body.data.discountApplied).toEqual([
      { campaignId: campaign.id, name: campaign.name, amount: 10000 }
    ])

    const applied = await applyPromo()
    expect(applied.status).toBe(200)
    const listed = applied.body.data.applicablePromos.find((p) => p.campaignId === campaign.id)
    expect(listed).toMatchObject({ discountAmount: 10000, reward: null })

    const sale = await request(app)
      .post('/order/create')
      .set(auth())
      .send({
        store: store.id,
        items: [{ product: product.id, quantity: 1 }],
        paymentMethod: 'cash',
        idempotencyKey: uniq('app1-counter')
      })
    expect(sale.status).toBe(201)
    expect(Number(sale.body.data.discountAmount)).toBe(10000)
    expect(Number(sale.body.data.totalPrice)).toBe(99900)
    expect(sale.body.data.promoCampaignId).toBe(campaign.id)
    expect(
      await db.promo_usage.count({ where: { campaignId: campaign.id, orderId: sale.body.data.id } })
    ).toBe(1)
  })

  test('a QR order records the campaign usage once and charges the quoted total', async () => {
    const campaign = await createCampaign({ discountType: 'percentage', discountValue: 10 })
    const res = await request(app)
      .post('/order/customer-create')
      .send({
        store: store.id,
        tableId: table.id,
        customerName: 'APP1 diner',
        items: [{ productId: product.id, productName: product.nameProduct, quantity: 1 }],
        session: uniq('app1-session')
      })
    expect(res.status).toBe(201)
    expect(Number(res.body.data.discountAmount)).toBe(10000)
    expect(Number(res.body.data.totalPrice)).toBe(99900)
    expect(res.body.data.promoCampaignId).toBe(campaign.id)
    expect(
      await db.promo_usage.count({ where: { campaignId: campaign.id, orderId: res.body.data.id } })
    ).toBe(1)
  })

  test('a fixed campaign-level discount applies', async () => {
    await createCampaign({ discountType: 'fixed', discountValue: 15000 })
    expect((await quote()).body.data.discountAmount).toBe(15000)
    expect((await customerQuote()).body.data.discountAmount).toBe(15000)
  })

  test('maxDiscount caps a percentage campaign-level discount', async () => {
    await createCampaign({ discountType: 'percentage', discountValue: 50, maxDiscount: 12000 })
    expect((await quote()).body.data.discountAmount).toBe(12000)
    expect((await customerQuote()).body.data.discountAmount).toBe(12000)
  })

  test('a fixed discount above the subtotal stops at the subtotal; total is never negative', async () => {
    await createCampaign({ discountType: 'fixed', discountValue: 150000 })
    const quoted = await quote()
    expect(quoted.status).toBe(200)
    expect(quoted.body.data.discountAmount).toBe(Price)
    expect(quoted.body.data.taxAmount).toBe(0)
    expect(quoted.body.data.totalPrice).toBe(0)

    const dinerQuote = await customerQuote()
    expect(dinerQuote.status).toBe(200)
    expect(dinerQuote.body.data.discountAmount).toBe(Price)
    expect(dinerQuote.body.data.totalPrice).toBe(0)
  })

  test('a campaign with both a reward and campaign fields uses the reward, not the sum', async () => {
    const campaign = await createCampaign({
      discountType: 'percentage',
      discountValue: 10,
      rewards: [{ rewardType: 'discount_fixed', rewardValue: 5000 }]
    })
    expect((await quote()).body.data.discountAmount).toBe(5000)
    expect((await customerQuote()).body.data.discountAmount).toBe(5000)

    const applied = await applyPromo()
    const listed = applied.body.data.applicablePromos.find((p) => p.campaignId === campaign.id)
    expect(listed.discountAmount).toBe(5000)
  })
})
