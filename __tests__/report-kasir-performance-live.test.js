process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// kasirPerformance used to read kasir_performance, filled only by
// performanceAggregation, which nothing calls — FE-POS Laporan Lanjutan
// "Kasir" (+ export) was always empty. It now comes from live orders with the
// Ringkasan Penjualan definitions (totalPrice − approved refunds).
//
// One store:
//   Ani   2 paid orders 30000 + 20000, the 20000 one has an approved 5000 refund
//         + 1 cancelled order (ignored)  → 45000, 2 trx, accuracy 50%
//   Budi  1 paid order 60000             → 60000, 1 trx, accuracy 100%
//   (no cashier) 1 paid QR order 10000   → "Tanpa kasir"
// Total 115000 = Ringkasan Penjualan for the same period.

const stamp = `${Date.now()}`
const ids = { orders: [], returns: [], users: [9731, 9732, 9733] }
let store = null
let token = null
let seq = 0

const order = async (fields) => {
  const row = await db.order.create({
    orderNumber: `RKP-${stamp}-${(seq += 1)}`,
    store: store.id,
    status: 'paid',
    paymentStatus: 'paid',
    discountAmount: 0,
    taxAmount: 0,
    source: 'pos',
    createdAt: new Date(),
    ...fields
  })
  ids.orders.push(row.id)
  return row
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `RKP_STORE_${stamp}`, status: 'active' }))
  const user = (id, userName, fullName, roleType) =>
    db.user.create({
      id,
      userName,
      email: `${userName}@test.com`,
      roleType,
      userType: roleType === 'kasir' ? 'user' : 'admin',
      store: store.id,
      status: 'active',
      fullName
    })
  await user(9731, `rkp_admin_${stamp}`, 'RKP Admin', 'admin')
  const ani = await user(9732, `rkp_ani_${stamp}`, `Ani ${stamp}`, 'kasir')
  const budi = await user(9733, `rkp_budi_${stamp}`, `Budi ${stamp}`, 'kasir')
  token = await signSessionToken({ id: 9731, userName: `rkp_admin_${stamp}`, roleType: 'admin', store: store.id }, JWT_SECRET)

  await order({ cashierId: ani.id, subTotal: 30000, totalPrice: 30000, totalQuantity: 3 })
  const refunded = await order({
    cashierId: ani.id,
    subTotal: 20000,
    totalPrice: 20000,
    totalQuantity: 2,
    paymentStatus: 'partially_refunded'
  })
  await order({ cashierId: ani.id, subTotal: 99000, totalPrice: 99000, totalQuantity: 9, status: 'cancelled' })
  await order({ cashierId: budi.id, subTotal: 60000, totalPrice: 60000, totalQuantity: 4 })
  await order({ cashierId: null, subTotal: 10000, totalPrice: 10000, totalQuantity: 1, source: 'qr' })

  const ret = await db.sales_return.create({
    order: refunded.id,
    store: store.id,
    returnNumber: `RKP-RET-${stamp}`,
    status: 'approved',
    reason: 'fixture',
    refundAmount: 5000,
    approvedAt: new Date()
  })
  ids.returns.push(ret.id)
})

afterAll(async () => {
  await db.sales_return.destroy({ where: { id: ids.returns }, force: true })
  await db.order.destroy({ where: { id: ids.orders }, force: true })
  await db.user.destroy({ where: { id: ids.users }, force: true })
  await db.location.destroy({ where: { id: store?.id }, force: true })
})

const range = () => ({
  startDate: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  endDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10)
})
const get = (key, query) =>
  request(app).get(`/report/data/${key}`).query(query).set('Authorization', `Bearer ${token}`)

describe('kasirPerformance comes from live sales', () => {
  test('per cashier: completed sales only, refunds netted, sorted by sales', async () => {
    const res = await get('kasirPerformance', range())
    expect(res.status).toBe(200)
    const rows = res.body.data.rows.map((r) => [r.cashier, r.totalSales, r.transactions, r.itemsSold, r.accuracyRate])
    expect(rows).toEqual([
      [`Budi ${stamp}`, 60000, 1, 4, 100],
      [`Ani ${stamp}`, 45000, 2, 5, 50],
      ['Tanpa kasir', 10000, 1, 1, 100]
    ])
    expect(res.body.data.rows[1].avgTransaction).toBe(22500)
  })

  test('cashier totals add up to Ringkasan Penjualan', async () => {
    const [kasir, sales] = await Promise.all([get('kasirPerformance', range()), get('sales', range())])
    expect(sales.status).toBe(200)
    const kasirTotal = kasir.body.data.rows.reduce((sum, r) => sum + r.totalSales, 0)
    const salesTotal = sales.body.data.rows.reduce((sum, r) => sum + r.sales, 0)
    expect(kasirTotal).toBe(115000)
    expect(kasirTotal).toBe(salesTotal)
  })

  test('a period with no sales is empty', async () => {
    const res = await get('kasirPerformance', { startDate: '2001-01-01', endDate: '2001-01-02' })
    expect(res.status).toBe(200)
    expect(res.body.data.rows).toEqual([])
  })
})
