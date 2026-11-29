process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// productSales / categorySales used to read product_sales_summary /
// category_sales_summary, which no production code ever writes — the
// reports (FE-POS Laporan Lanjutan "Produk"/"Kategori" + export) were always
// empty. They now come from live order_item data, like profitPerProduct.
//
// One store:
//   Teh (Minuman)   paid 3 × 5000 = 15000 (hpp 2000)
//   Kopi (Minuman)  paid 2 × 10000 = 20000 (hpp 4000) + 1 cancelled (ignored)
//   Roti (deleted category)  partially refunded 2 × 8000 = 16000 (hpp 3000), 1 returned (8000)
// Expected productSales: Kopi 20000, Teh 15000, Roti 8000.
// Expected categorySales: Minuman 35000 (5 qty), Tanpa kategori 8000.

const stamp = `${Date.now()}`
const ids = { orders: [], items: [], returns: [], products: [], users: [9721] }
let store = null
let category = null
let oldCategory = null
let token = null
let seq = 0

const order = async (fields) => {
  const row = await db.order.create({
    orderNumber: `RPCS-${stamp}-${(seq += 1)}`,
    store: store.id,
    status: 'paid',
    paymentStatus: 'paid',
    discountAmount: 0,
    totalQuantity: 1,
    source: 'pos',
    createdAt: new Date(),
    ...fields
  })
  ids.orders.push(row.id)
  return row
}
const item = async (o, product, quantity, price, hppSnapshot) => {
  const row = await db.order_item.create({
    order: o.id,
    product: product.id,
    productName: product.nameProduct,
    quantity,
    price,
    totalPrice: quantity * price,
    hppSnapshot,
    status: 'served'
  })
  ids.items.push(row.id)
  return row
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `RPCS_STORE_${stamp}`, status: 'active' }))
  category = await db.category.create({ name: `RPCS_MINUMAN_${stamp}` })
  const teh = await db.product.create({ nameProduct: `RPCS_TEH_${stamp}`, category: category.id, price: 5000 })
  const kopi = await db.product.create({ nameProduct: `RPCS_KOPI_${stamp}`, category: category.id, price: 10000 })
  // A category deleted after its products were sold → reported as "Tanpa kategori".
  oldCategory = await db.category.create({ name: `RPCS_OLD_${stamp}` })
  const roti = await db.product.create({ nameProduct: `RPCS_ROTI_${stamp}`, category: oldCategory.id, price: 8000 })
  ids.products.push(teh.id, kopi.id, roti.id)
  await oldCategory.destroy()

  await db.user.create({
    id: 9721,
    userName: `rpcs_admin_${stamp}`,
    email: `rpcs-${stamp}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active',
    fullName: 'RPCS Admin'
  })
  token = await signSessionToken({ id: 9721, userName: `rpcs_admin_${stamp}`, roleType: 'admin', store: store.id }, JWT_SECRET)

  await item(await order({ subTotal: 15000, taxAmount: 0, totalPrice: 15000 }), teh, 3, 5000, 2000)
  await item(await order({ subTotal: 20000, taxAmount: 0, totalPrice: 20000 }), kopi, 2, 10000, 4000)
  await item(await order({ subTotal: 10000, taxAmount: 0, totalPrice: 10000, status: 'cancelled' }), kopi, 1, 10000, 4000)
  const r = await order({ subTotal: 16000, taxAmount: 0, totalPrice: 16000, paymentStatus: 'partially_refunded' })
  const returned = await item(r, roti, 2, 8000, 3000)
  const ret = await db.sales_return.create({
    order: r.id,
    store: store.id,
    returnNumber: `RPCS-RET-${stamp}`,
    status: 'approved',
    reason: 'fixture',
    refundAmount: 8000,
    approvedAt: new Date()
  })
  ids.returns.push(ret.id)
  await db.sales_return_item.create({ salesReturn: ret.id, product: roti.id, orderItem: returned.id, qty: 1, price: 8000 })
})

afterAll(async () => {
  await db.sales_return_item.destroy({ where: { salesReturn: ids.returns }, force: true })
  await db.sales_return.destroy({ where: { id: ids.returns }, force: true })
  await db.order_item.destroy({ where: { id: ids.items }, force: true })
  await db.order.destroy({ where: { id: ids.orders }, force: true })
  await db.product.destroy({ where: { id: ids.products }, force: true })
  await db.category.destroy({ where: { id: [category?.id, oldCategory?.id].filter(Boolean) }, force: true })
  await db.user.destroy({ where: { id: ids.users }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

const range = () => ({
  startDate: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  endDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10)
})

describe('productSales / categorySales come from live sales', () => {
  test('productSales: completed sales only, returns netted, sorted by revenue', async () => {
    const res = await request(app).get('/report/data/productSales').query(range()).set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(200)
    const rows = res.body.data.rows.map((r) => [r.product, r.quantitySold, r.revenue])
    expect(rows).toEqual([
      [`RPCS_KOPI_${stamp}`, 2, 20000],
      [`RPCS_TEH_${stamp}`, 3, 15000],
      [`RPCS_ROTI_${stamp}`, 2, 8000]
    ])
    const kopi = res.body.data.rows[0]
    expect(kopi.cost).toBe(8000)
    expect(kopi.profit).toBe(12000)
  })

  test('categorySales: products rolled up by category, uncategorised grouped', async () => {
    const res = await request(app).get('/report/data/categorySales').query(range()).set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(200)
    const rows = res.body.data.rows.map((r) => [r.category, r.quantitySold, r.revenue])
    expect(rows).toEqual([
      [`RPCS_MINUMAN_${stamp}`, 5, 35000],
      ['Tanpa kategori', 2, 8000]
    ])
  })
})
