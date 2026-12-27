'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { randomUUID } = require('crypto')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')

// "1-1 dari 2" with a single transfer: the total counted the joined items.
// Every list below has one document with two child rows, so its total is 1.

const S = Date.now()
let store, branch, table, session, token

const total = async (url) => {
  const res = await request(app).get(url).set('Authorization', `Bearer ${token}`)
  expect([url, res.status]).toEqual([url, 200])
  const body = res.body
  return body.pagination?.total ?? body.count ?? body.data?.total
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `LT_A_${S}`, status: 'active' }))
  branch = await db.location.create(await withTestTenant({ name: `LT_B_${S}`, status: 'active' }))
  const user = await db.user.create({
    userName: `lt_${S}`, roleType: 'super_admin', userType: 'admin', store: store.id, status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'super_admin', store: store.id },
    process.env.JWT_SECRET_KEY || 'secret-key-user'
  )
  const category = await db.category.create({ name: `lt-${S}`, status: 'active' })
  const product = await db.product.create({
    nameProduct: `LT ${S}`, category: category.id, price: 1000, stock: 10, status: 'active', store: store.id
  })
  table = await db.table.create({ store: store.id, name: `T${S}`, status: 'available' })
  session = randomUUID()
  const order = await db.order.create({
    store: store.id, orderNumber: `LT-${S}`, source: 'qr', tableId: table.id, session,
    totalPrice: 2000, totalQuantity: 2, status: 'pending'
  })
  const twice = (model, row) => model.bulkCreate([{ ...row }, { ...row }])
  await twice(db.order_item, { order: order.id, product: product.id, productName: 'LT', quantity: 1, price: 1000, totalPrice: 1000 })

  const transfer = await db.stock_transfer.create({
    transferNumber: `LT-${S}`, fromStore: store.id, toStore: branch.id, status: 'sent'
  })
  await twice(db.stock_transfer_item, { stockTransfer: transfer.id, product: product.id, qty: 1 })

  const account = await db.account.create({ store: store.id, code: '1100', name: 'Kas', type: 'asset', normalBalance: 'debit' })
  const entry = await db.journal_entry.create({ store: store.id, entryNumber: `LT-${S}`, date: '2026-12-27', description: 'LT', sourceType: 'manual' })
  await twice(db.journal_entry_line, { journalEntry: entry.id, account: account.id, debit: 0, credit: 0 })

  const ar = await db.accounts_receivable.create({
    orderId: order.id, store: store.id, invoiceNo: `LT-${S}`, invoiceDate: '2026-12-27', dueDate: '2027-01-27',
    totalAmount: 2000, paidAmount: 0, outstandingAmount: 2000, status: 'unpaid'
  })
  await twice(db.ar_payment, { arId: ar.id, amount: 1, paymentDate: '2026-12-27', paymentMethod: 'cash' })

  const ret = await db.sales_return.create({ store: store.id, returnNumber: `LT-${S}`, status: 'pending', order: order.id })
  await twice(db.sales_return_item, { salesReturn: ret.id, product: product.id, qty: 1, price: 1 })

  const bundle = await db.product_bundle.create({ name: `LT ${S}`, bundlePrice: 1000, store: store.id, status: 'active' })
  await twice(db.product_bundle_item, { bundleId: bundle.id, product: product.id, quantity: 1 })
})
afterAll(() => db.sequelize.close())

test.each([
  ['stock transfer', () => `/pos/transfer-history?store=${store.id}`],
  ['journal', () => `/accounting/journals?store=${store.id}`],
  ['receivable', () => `/accounts-receivable/list?store=${store.id}`],
  ['sales return', () => `/sales-return/get-all?store=${store.id}`],
  ['bundle', () => `/product-bundle/get-all?store=${store.id}`],
  ['diner orders', () => `/order/customer-orders?store=${store.id}&tableId=${table.id}&session=${session}`]
])('%s list counts documents, not their rows', async (_name, url) => {
  expect(await total(url())).toBe(1)
})
