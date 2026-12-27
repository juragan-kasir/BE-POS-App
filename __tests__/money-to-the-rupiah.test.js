process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { resolveProductUnitCosts } = require('../api/service/itemCostService')
const accounting = require('../api/service/accountingService')
const { ThermalPrinter } = require('../api/service/thermalPrinter')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const stamp = `${Date.now()}`
const USER = 8651
const day = (offset) => new Date(Date.now() + offset * 86400000)
const range = {
  startDate: day(-1).toISOString().slice(0, 10),
  endDate: day(1).toISOString().slice(0, 10)
}

let store
let category
let token
let slice
let drink
let seq = 0
const tag = () => `MTR-${stamp}-${(seq += 1)}`

// A paid cash sale with its ledger row; lines are [product, qty, price, hpp].
const sale = async (lines, { discount = 0, tax = 0, service = 0, at = new Date() } = {}) => {
  const subTotal = lines.reduce((s, [, qty, price]) => s + qty * price, 0)
  const totalPrice = subTotal - discount + tax + service
  const order = await db.order.create({
    orderNumber: tag(),
    store: store.id,
    status: 'paid',
    paymentStatus: 'paid',
    source: 'pos',
    paymentMethod: 'cash',
    subTotal,
    discountAmount: discount,
    taxAmount: tax,
    serviceChargeAmount: service,
    totalPrice,
    totalQuantity: 1,
    createdAt: at
  })
  const items = []
  for (const [product, quantity, price, hppSnapshot] of lines) {
    items.push(
      await db.order_item.create({
        order: order.id,
        product: product.id,
        productName: product.nameProduct,
        quantity,
        price,
        totalPrice: quantity * price,
        hppSnapshot,
        status: 'served'
      })
    )
  }
  await db.transaction.create({
    order: order.id,
    store: store.id,
    typePayment: 'CASH',
    amount: totalPrice
  })
  return { order, items }
}

const askReturn = (order, lines) =>
  request(app)
    .post(`/pos/order/${order.id}/return`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      store: store.id,
      reason: 'uji',
      items: lines.map(([item, qty]) => ({
        productId: item.product,
        orderItemId: item.id,
        qty
      }))
    })

const approve = (id) =>
  db.sales_return.update({ status: 'approved', approvedAt: new Date() }, { where: { id } })

const report = async (key, query = range) => {
  const res = await request(app)
    .get(`/report/data/${key}`)
    .set('Authorization', `Bearer ${token}`)
    .query({ store: store.id, ...query })
  expect(res.status).toBe(200)
  return res.body.data.rows
}
const total = (rows, key) => rows.reduce((s, r) => s + Number(r[key] || 0), 0)

const ingredientValue = async () => {
  const res = await request(app)
    .get('/pos/dashboard/super-admin')
    .set('Authorization', `Bearer ${token}`)
    .query({ store: store.id, ...range })
  expect(res.status).toBe(200)
  const text = JSON.stringify(res.body.data)
  return Number(text.match(/"ingredient(?:Value|StockValue)?":"?(\d+)/)[1])
}

const clearSales = async () => {
  const idsOf = async (model) =>
    (await model.findAll({ where: { store: store.id }, attributes: ['id'], paranoid: false })).map(
      (r) => r.id
    )
  const orders = await idsOf(db.order)
  const returns = await idsOf(db.sales_return)
  await db.sales_return_item.destroy({ where: { salesReturn: returns }, force: true })
  await db.sales_return.destroy({ where: { id: returns }, force: true })
  await db.transaction.destroy({ where: { order: orders }, force: true })
  await db.order_item.destroy({ where: { order: orders }, force: true })
  await db.order.destroy({ where: { id: orders }, force: true })
  await db.stock_history.destroy({ where: { store: store.id }, force: true })
  await db.expense.destroy({ where: { store: store.id }, force: true })
}

beforeAll(async () => {
  store = await db.location.create(
    await withTestTenant({ name: `MTR_STORE_${stamp}`, status: 'active' })
  )
  category = await db.category.create({ name: `MTR_CAT_${stamp}` })
  slice = await db.product.create({
    nameProduct: `MTR_SLICE_${stamp}`,
    category: category.id,
    price: 3333
  })
  drink = await db.product.create({
    nameProduct: `MTR_DRINK_${stamp}`,
    category: category.id,
    price: 37,
    inventoryMode: 'make_to_order'
  })
  await db.user.create({
    id: USER,
    userName: `mtr_${stamp}`,
    email: `mtr-${stamp}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    status: 'active',
    fullName: 'MTR'
  })
  token = await signSessionToken(
    { id: USER, userName: `mtr_${stamp}`, roleType: 'super_admin' },
    JWT_SECRET
  )
})

afterEach(clearSales)

afterAll(async () => {
  const boms = (
    await db.bom_header.findAll({ where: { store: store.id }, attributes: ['id'] })
  ).map((b) => b.id)
  await db.bom_line.destroy({ where: { bomHeaderId: boms }, force: true })
  await db.bom_header.destroy({ where: { id: boms }, force: true })
  await db.ingredient.destroy({ where: { store: store.id }, force: true })
  const entries = (
    await db.journal_entry.findAll({ where: { store: store.id }, attributes: ['id'] })
  ).map((e) => e.id)
  await db.journal_entry_line.destroy({ where: { journalEntry: entries }, force: true })
  await db.journal_entry.destroy({ where: { id: entries }, force: true })
  await db.account.destroy({ where: { store: store.id }, force: true })
  await db.product.destroy({ where: { id: [slice.id, drink.id] }, force: true })
  await db.category.destroy({ where: { id: category.id }, force: true })
  await db.user.destroy({ where: { id: USER }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

describe('returns give back exactly what the sale collected', () => {
  test('three slices returned one by one: Rp11.599, not Rp11.598', async () => {
    const { order, items } = await sale([[slice, 3, 3333, 1000]], { tax: 1100, service: 500 })
    let refunded = 0
    for (let i = 0; i < 3; i += 1) {
      const res = await askReturn(order, [[items[0], 1]])
      expect(res.status).toBe(201)
      refunded += Number(res.body.data.refundAmount)
    }
    expect(refunded).toBe(11599)
  })

  test('the last return is not refused when single refunds round up', async () => {
    // Rp5 over three units rounds to 2 + 2 + 2: the third used to get a 409.
    const { order, items } = await sale([[slice, 3, 2, 1]], { discount: 1 })
    let refunded = 0
    for (let i = 0; i < 3; i += 1) {
      const res = await askReturn(order, [[items[0], 1]])
      expect(res.status).toBe(201)
      refunded += Number(res.body.data.refundAmount)
    }
    expect(refunded).toBe(5)
  })

  test('the same product on two lines refunds the line that was chosen', async () => {
    const { order, items } = await sale([
      [slice, 1, 5000, 1000],
      [slice, 1, 9000, 1000]
    ])
    const res = await askReturn(order, [[items[1], 1]])
    expect(res.status).toBe(201)
    expect(Number(res.body.data.refundAmount)).toBe(9000)
  })

  test('one request cannot return a line twice', async () => {
    const { order, items } = await sale([
      [slice, 1, 5000, 1000],
      [drink, 1, 9000, 1000]
    ])
    const res = await askReturn(order, [
      [items[0], 1],
      [items[0], 1]
    ])
    expect(res.status).toBe(409)
  })
})

describe('cost of goods', () => {
  test('a drink sold per ml keeps the fraction of a rupiah in its unit cost', async () => {
    const sugar = await db.ingredient.create({
      name: `MTR_SUGAR_${stamp}`,
      store: store.id,
      unit: 'kg',
      baseUnit: 'gram',
      conversionFactor: 1000,
      costPrice: 10000,
      stock: 900000,
      status: 'active'
    })
    const bom = await db.bom_header.create({
      productId: drink.id,
      store: store.id,
      name: 'r',
      status: 'active',
      totalQty: 3
    })
    await db.bom_line.create({
      bomHeaderId: bom.id,
      ingredientId: sugar.id,
      qty: 1,
      unit: 'gram'
    })
    const cost = (await resolveProductUnitCosts([drink.id], store.id)).get(drink.id)
    // Rp10 ÷ 3 ml; at Rp3,33 ten liters were Rp33 short.
    expect(Math.round(cost * 10000)).toBe(33333)
    const { items } = await sale([[drink, 10000, 37, cost]])
    await items[0].reload()
    expect(Math.round(Number(items[0].hppSnapshot) * 10000)).toBe(33333)
    expect(total(await report('daily'), 'totalHpp')).toBe(33333)
  })

  test('ingredient stock is valued per base unit, not grams × price per kg', async () => {
    const before = await ingredientValue()
    await db.ingredient.create({
      name: `MTR_GINGER_${stamp}`,
      store: store.id,
      unit: 'kg',
      baseUnit: 'gram',
      conversionFactor: 1000,
      costPrice: 25000,
      stock: 9000,
      status: 'active'
    })
    expect((await ingredientValue()) - before).toBe(225000)
  })
})

describe('every report tells the same story', () => {
  const fullReturn = async () => {
    const { order, items } = await sale(
      [
        [slice, 7, 4750, 1375.33333333],
        [drink, 333, 37, 5.12345678]
      ],
      { discount: 3190, tax: 4664, service: 2120 }
    )
    const [bread, ginger] = items
    for (const lines of [
      [[bread, 3]],
      [
        [ginger, 111],
        [bread, 2]
      ],
      [
        [bread, 2],
        [ginger, 222]
      ]
    ]) {
      const res = await askReturn(order, lines)
      expect(res.status).toBe(201)
      await approve(res.body.data.id)
    }
  }

  test('a sale returned in three parts leaves nothing behind', async () => {
    await fullReturn()
    const [row] = await report('daily')
    expect(row).toMatchObject({
      totalPenjualanBersih: 0,
      pajak: 0,
      serviceCharge: 0,
      totalHpp: 0,
      grossProfit: 0
    })
    expect(total(await report('profitPerProduct'), 'profit')).toBe(0)
  })

  test('profit per product adds up to the daily gross profit, discounts included', async () => {
    await sale(
      [
        [slice, 3, 3333, 1000.3333],
        [drink, 777, 37, 5.12345678]
      ],
      { discount: 2711, tax: 3963 }
    )
    await fullReturn()
    const gross = total(await report('daily'), 'grossProfit')
    const products = await report('profitPerProduct')
    expect(total(products, 'totalSales')).toBe(9999 + 28749 - 2711)
    expect(total(products, 'totalHpp')).toBe(3001 + 3981)
    expect(total(products, 'profit')).toBe(gross)
    expect(total(await report('categorySales'), 'profit')).toBe(gross)
  })

  test('a refund or an expense on a day without sales is still in the daily report', async () => {
    const { order, items } = await sale([[slice, 1, 10000, 4000]], { at: day(-2) })
    const res = await askReturn(order, [[items[0], 1]])
    await approve(res.body.data.id)
    await db.expense.create({
      store: store.id,
      expenseNumber: tag(),
      amount: 2500,
      date: new Date(),
      status: 'approved',
      isActive: true
    })
    const rows = await report('daily', {
      startDate: day(-3).toISOString().slice(0, 10),
      endDate: range.endDate
    })
    expect(total(rows, 'grossProfit')).toBe(0)
    expect(total(rows, 'netProfit')).toBe(-2500)
  })

  test('the refund journal takes tax and service charge off their own accounts', async () => {
    const { order, items } = await sale([[slice, 2, 10000, 4000.4]], { tax: 2200, service: 1000 })
    const { data } = (await askReturn(order, [[items[0], 1]])).body
    await approve(data.id)
    const entry = await accounting.postSalesReturnJournal({
      store: store.id,
      returnId: data.id,
      returnNumber: data.returnNumber,
      orderId: order.id,
      refundAmount: 11600,
      refundMethod: 'cash',
      date: new Date(),
      createdBy: USER
    })
    const rows = await db.sequelize.query(
      `SELECT a.code, l.debit::int AS debit, l.credit::int AS credit
         FROM journal_entry_line l JOIN account a ON a.id = l.account
        WHERE l."journalEntry" = :id ORDER BY a.code`,
      { replacements: { id: entry.id }, type: db.sequelize.QueryTypes.SELECT }
    )
    expect(rows).toEqual([
      { code: '1000', debit: 0, credit: 11600 },
      { code: '1200', debit: 4000, credit: 0 },
      { code: '2100', debit: 1100, credit: 0 },
      { code: '4000', debit: 10000, credit: 0 },
      { code: '4100', debit: 500, credit: 0 },
      { code: '5000', debit: 0, credit: 4000 }
    ])
  })

  test('receipt data names the unit and the service charge', async () => {
    const { order } = await sale([[drink, 250, 37, 10]], { tax: 1018, service: 463 })
    const res = await request(app)
      .get(`/order/get-order/${order.id}`)
      .query({ store: store.id })
      .set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(200)
    expect(res.body.data.items[0].unit).toBe(drink.unit)

    const text = new ThermalPrinter({})
      .generateReceipt({
        storeName: 'T',
        storeAddress: 'A',
        items: [{ nameProduct: 'Wedang', quantity: 250, sellingPrice: 37, totalPrice: 9250 }],
        subtotal: 9250,
        tax: 1018,
        serviceCharge: 463,
        total: 10731,
        paymentMethod: 'Tunai',
        amountPaid: 10731
      })
      .toString()
    expect(text).toMatch(/Biaya Layanan\s+\S*463/)
  })

  test('ingredient stock keeps the cents of its average cost, unless the price was retyped', async () => {
    const wedang = (extra) => db.ingredient.create({
      name: `MTR_WEDANG_${stamp}_${extra.costPrice}`, store: store.id, unit: 'ml', baseUnit: 'ml',
      conversionFactor: 1, stock: 10000, status: 'active', ...extra
    })
    const before = await ingredientValue()
    await wedang({ costPrice: 8, exactBaseCost: 8.3 })
    expect((await ingredientValue()) - before).toBe(83000)
    // 10 typed by hand: the older average no longer counts.
    await wedang({ costPrice: 10, exactBaseCost: 8.3 })
    expect((await ingredientValue()) - before).toBe(183000)
  })
})
