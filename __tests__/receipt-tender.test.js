process.env.NODE_ENV = 'test'

// The staff receipt read cashAmount/changeAmount from the order, which has no
// such columns: a reprint showed "Bayar Rp 0" and never the change. The money
// the customer handed over is on the payment rows.

const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const receiptController = require('../api/controller/receipt')

let store
const orders = []

const readReceipt = async (order) => {
  const res = {
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    }
  }
  await receiptController.getOrderReceipt(
    {
      params: { orderId: order.id },
      user: { id: 9931, roleType: 'admin', store: store.id },
      storeId: store.id,
      ip: '127.0.0.1',
      get: () => 'jest'
    },
    res
  )
  expect(res.statusCode).toBe(200)
  return res.body.data
}

const paidOrder = async (totalPrice, payments) => {
  const order = await db.order.create({
    orderNumber: `RECEIPT-TENDER-${orders.length + 1}`,
    store: store.id,
    customerName: 'Pembeli',
    status: 'paid',
    paymentStatus: 'paid',
    subTotal: totalPrice,
    totalPrice
  })
  orders.push(order)
  for (const row of payments) {
    await db.transaction.create({ order: order.id, ...row })
  }
  return order
}

beforeAll(async () => {
  store = await db.location.create(
    await withTestTenant({ name: 'RECEIPT_TENDER_STORE', status: 'active', timezone: 'Asia/Jakarta' })
  )
})

afterAll(async () => {
  await db.auditLog.destroy({ where: { store: store.id }, force: true, __auditMaintenance: true })
  const ids = orders.map((order) => order.id)
  await db.transaction.destroy({ where: { order: ids }, force: true })
  await db.order.destroy({ where: { id: ids }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

test('cash receipt carries the money received and the change', async () => {
  const receipt = await readReceipt(
    await paidOrder(75000, [
      { typePayment: 'CASH', amount: 75000, cashReceived: 100000, changeGiven: 25000 }
    ])
  )
  expect(receipt).toMatchObject({ total: 75000, cashAmount: 100000, changeAmount: 25000 })
})

test('non-cash receipt shows the amount paid and no change', async () => {
  const receipt = await readReceipt(
    await paidOrder(75000, [{ typePayment: 'QRIS', amount: 75000, referenceNumber: 'QR-1' }])
  )
  expect(receipt).toMatchObject({ cashAmount: 75000, changeAmount: 0 })
})

test('split payment adds up, and a later refund does not lower what was paid', async () => {
  const receipt = await readReceipt(
    await paidOrder(75000, [
      { typePayment: 'QRIS', amount: 50000, referenceNumber: 'QR-2' },
      { typePayment: 'CASH', amount: 25000, cashReceived: 30000, changeGiven: 5000 },
      { typePayment: 'CASH', amount: -10000 }
    ])
  )
  expect(receipt).toMatchObject({ cashAmount: 80000, changeAmount: 5000 })
})

test('an unpaid order shows zero paid, not the total', async () => {
  const receipt = await readReceipt(await paidOrder(75000, []))
  expect(receipt).toMatchObject({ cashAmount: 0, changeAmount: 0 })
})

test('the date is a real timestamp the app can show in outlet time', async () => {
  const order = await paidOrder(1000, [{ typePayment: 'CASH', amount: 1000 }])
  const receipt = await readReceipt(order)
  expect(new Date(receipt.date).getTime()).toBe(new Date(order.createdAt).getTime())
})
