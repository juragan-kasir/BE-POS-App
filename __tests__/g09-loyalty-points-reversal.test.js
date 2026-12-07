process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// G-09 (V1 gap register 2026-12-05; DR-23 §H, finding P-3):
//   1. discount-redeemed points are restored on cancel/void/full return;
//      a partial return restores floor(redeemed x returnedRawBase / orderRawBase)
//      with a cumulative cap so a full return restores exactly the redeemed
//      amount;
//   2. the earned-points clawback is NOT floored at zero — the balance may go
//      negative after a void/return (the record allows a negative balance);
//   3. an insufficient points balance is refused with code INSUFFICIENT_POINTS,
//      not a plain 422/400.
//
// Black-box through the HTTP routes; final balance read from the member row.

const request = require('supertest')
const { withIdempotencyKey } = require('../test-helpers/idempotency')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

let store = null
let category = null
let productRedeem = null // point: 0 — isolates redemption/restore math
let productEarn = null // point: 5 — isolates earned/clawback math
let adminUser = null
let adminToken = null
let cashierUser = null
let cashierToken = null
let counter = 0

const unique = (p) => `${p}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

async function makeMember(totalPoints) {
  return db.member.create({
    name: unique('G09_MEMBER'),
    phoneNumber: `08${Math.floor(1e9 + Math.random() * 9e9)}`,
    store: store.id,
    totalPoints,
    lifetimePoints: totalPoints,
    status: 'active'
  })
}

const memberPoints = async (id) =>
  Number((await db.member.findByPk(id)).totalPoints)

const createOrder = ({ product, qty, redeemedPoints, customerId }) =>
  request(app)
    .post('/order/create')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(
      withIdempotencyKey({
        store: store.id,
        items: [{ product: product.id, quantity: qty }],
        paymentMethod: 'cash',
        cashierName: 'G09 Cashier',
        ...(customerId ? { customerId } : {}),
        ...(redeemedPoints !== undefined ? { redeemedPoints } : {})
      })
    )

const updateStatus = (id, status, reason = 'G09 test reason') =>
  request(app)
    .put('/order/update-status')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id, store: store.id, status, reason })

async function makeReturn({ order, product, qty, refundAmount }) {
  counter += 1
  const oi = await db.order_item.findOne({ where: { order: order.id, product: product.id } })
  const ret = await db.sales_return.create({
    order: order.id,
    store: store.id,
    returnNumber: unique(`SR-G09-${counter}`),
    status: 'pending',
    reason: 'G09 test return',
    refundAmount,
    refundMethod: 'CASH'
  })
  await db.sales_return_item.create({
    salesReturn: ret.id,
    product: product.id,
    orderItem: oi.id,
    qty,
    price: Math.round(refundAmount / qty),
    unit: 'pcs'
  })
  return ret
}

const approveReturn = (ret) =>
  request(app)
    .patch(`/sales-return/approve/${ret.id}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ id: ret.id })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('G09_STORE'), status: 'active' }))
  category = await db.category.create({ name: unique('G09_CAT') })
  productRedeem = await db.product.create({
    nameProduct: unique('G09_REDEEM_PRODUCT'),
    category: category.id,
    price: 10000,
    costPrice: 1000,
    point: 0,
    stock: 2000
  })
  productEarn = await db.product.create({
    nameProduct: unique('G09_EARN_PRODUCT'),
    category: category.id,
    price: 10000,
    costPrice: 1000,
    point: 5,
    stock: 2000
  })
  for (const p of [productRedeem, productEarn]) {
    await db.product_store_stock.create({ product: p.id, store: store.id, stock: 2000 })
  }

  adminUser = await db.user.create({
    userName: unique('g09_admin'),
    email: `${unique('g09_admin')}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  cashierUser = await db.user.create({
    userName: unique('g09_cashier'),
    email: `${unique('g09_cashier')}@test.com`,
    roleType: 'kasir',
    userType: 'kasir',
    store: store.id,
    status: 'active'
  })
  adminToken = await signSessionToken(
    { id: adminUser.id, userName: adminUser.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  cashierToken = await signSessionToken(
    { id: cashierUser.id, userName: cashierUser.userName, roleType: 'kasir', store: store.id },
    JWT_SECRET
  )

  await db.cashRegister.create({
    store: store.id,
    user: adminUser.id,
    status: 'open',
    openingBalance: 0,
    openedAt: new Date()
  })
  // Explicit 0% keeps the order total = subTotal - discount, so the
  // proportional assertions below are exact.
  await db.taxConfig.create({
    name: unique('G09_PPN'),
    rate: 0,
    type: 'ppn',
    status: 'active',
    store: store.id
  })
})

afterAll(async () => {
  const orderIds = (
    await db.order.findAll({ where: { store: store?.id }, attributes: ['id'] })
  ).map((o) => o.id)
  const returns = await db.sales_return.findAll({
    where: { store: store?.id },
    attributes: ['id']
  })
  await db.sales_return_item.destroy({
    where: { salesReturn: returns.map((r) => r.id) },
    force: true
  })
  // Refund rows reference salesReturnId — drop them before the returns.
  await db.transaction.destroy({ where: { order: orderIds }, force: true })
  await db.sales_return.destroy({ where: { store: store?.id }, force: true })
  await db.order_item.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: { order: orderIds }, force: true })
  await db.order.destroy({ where: { store: store?.id }, force: true })
  await db.table.destroy({ where: { store: store?.id }, force: true })
  const memberIds = (
    await db.member.findAll({ where: { store: store?.id }, attributes: ['id'] })
  ).map((m) => m.id)
  await db.member_point_history.destroy({ where: { member: memberIds }, force: true })
  await db.member.destroy({ where: { store: store?.id }, force: true })
  await db.best_selling.destroy({ where: { store: store?.id }, force: true })
  await db.stock_history.destroy({ where: { store: store?.id }, force: true })
  await db.product_store_stock.destroy({ where: { store: store?.id }, force: true })
  await db.product.destroy({ where: { id: [productRedeem?.id, productEarn?.id].filter(Boolean) }, force: true })
  await db.category.destroy({ where: { id: category?.id }, force: true })
  await db.cashRegister.destroy({ where: { store: store?.id }, force: true })
  await db.taxConfig.destroy({ where: { store: store?.id }, force: true })
  await db.user.destroy({ where: { id: [adminUser?.id, cashierUser?.id].filter(Boolean) }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

describe('G-09 redeemed-point restoration', () => {
  test('void restores the discount-redeemed points', async () => {
    const member = await makeMember(5000)
    const create = await createOrder({
      product: productRedeem,
      qty: 2,
      redeemedPoints: 1000,
      customerId: member.id
    })
    expect(create.status).toBe(201)
    expect(await memberPoints(member.id)).toBe(4000)

    const voided = await updateStatus(create.body.data.id, 'void')
    expect(voided.status).toBe(200)

    expect(await memberPoints(member.id)).toBe(5000)
  })

  test('full return restores the discount-redeemed points', async () => {
    const member = await makeMember(5000)
    const create = await createOrder({
      product: productRedeem,
      qty: 2,
      redeemedPoints: 1000,
      customerId: member.id
    })
    expect(create.status).toBe(201)
    const order = await db.order.findByPk(create.body.data.id)
    expect(await memberPoints(member.id)).toBe(4000)

    const ret = await makeReturn({
      order,
      product: productRedeem,
      qty: 2,
      refundAmount: Number(order.totalPrice)
    })
    const approved = await approveReturn(ret)
    expect(approved.status).toBe(200)

    expect(await memberPoints(member.id)).toBe(5000)
  })

  test('partial return restores the proportional share only', async () => {
    const member = await makeMember(5000)
    const create = await createOrder({
      product: productRedeem,
      qty: 10,
      redeemedPoints: 1000,
      customerId: member.id
    })
    expect(create.status).toBe(201)
    const order = await db.order.findByPk(create.body.data.id)
    expect(await memberPoints(member.id)).toBe(4000)

    // Half the order returned -> floor(1000 * 50000 / 100000) = 500 back.
    const ret = await makeReturn({
      order,
      product: productRedeem,
      qty: 5,
      refundAmount: Math.round(Number(order.totalPrice) / 2)
    })
    const approved = await approveReturn(ret)
    expect(approved.status).toBe(200)

    expect(await memberPoints(member.id)).toBe(4500)
  })
})

describe('G-09 clawback is not floored at zero', () => {
  test('void after the earned points were spent drives the balance negative', async () => {
    const member = await makeMember(0)
    const create = await createOrder({ product: productEarn, qty: 2, customerId: member.id })
    expect(create.status).toBe(201)
    // Earned 5 x 2 = 10 at PAID.
    expect(await memberPoints(member.id)).toBe(10)

    // Simulate the member having spent the earned points elsewhere.
    await db.member.update({ totalPoints: 0 }, { where: { id: member.id } })

    const voided = await updateStatus(create.body.data.id, 'void')
    expect(voided.status).toBe(200)

    // Full clawback of 10 applies even though the balance was 0.
    expect(await memberPoints(member.id)).toBe(-10)
  })
})

describe('G-09 INSUFFICIENT_POINTS refusal code', () => {
  test('order-create redemption above balance returns INSUFFICIENT_POINTS', async () => {
    const member = await makeMember(100)
    const res = await createOrder({
      product: productRedeem,
      qty: 1,
      redeemedPoints: 5000,
      customerId: member.id
    })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('INSUFFICIENT_POINTS')
  })

  test('points settlement above balance returns INSUFFICIENT_POINTS', async () => {
    const member = await makeMember(100)
    const table = await db.table.create({ store: store.id, name: unique('G09_TABLE') })
    const qr = await request(app)
      .post('/order/customer-create')
      .send({
        store: store.id,
        tableId: table.id,
        customerName: unique('G09 Guest'),
        items: [{ productId: productRedeem.id, productName: productRedeem.nameProduct, quantity: 1 }],
        idempotencyKey: unique('g09qr')
      })
    expect(qr.status).toBe(201)
    await db.order.update({ customerId: member.id }, { where: { id: qr.body.data.id } })

    const settle = await request(app)
      .put('/order/update-status')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ id: qr.body.data.id, store: store.id, status: 'paid', paymentMethod: 'points' })

    expect(settle.status).toBe(422)
    expect(settle.body.code).toBe('INSUFFICIENT_POINTS')
  })
})
