process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const {
  getStoreLocalDate,
  getStoreDayBounds,
  shiftDateString
} = require('../utils/businessDate')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = Date.now()
const TZ = 'Asia/Jakarta'
const ids = { tenants: [], stores: [], users: [], orders: [], products: [], categories: [] }
let auth
let productA
let productB
let orderReady
let orderSelf
let orderOld

const createOrder = async ({ at, paymentStatus, totalPrice, items, laundry, payments }) => {
  const order = await db.order.create({
    orderNumber: `RPT-${RUN}-${ids.orders.length + 1}`,
    store: ids.stores[0],
    tenantId: ids.tenants[0],
    customerName: `Pelanggan ${ids.orders.length + 1}`,
    customerPhone: '081200000000',
    totalPrice,
    totalQuantity: 1,
    status: 'pending',
    paymentStatus,
    createdAt: new Date(at),
    updatedAt: new Date(at)
  })
  ids.orders.push(order.id)
  for (const item of items) {
    await db.order_item.create({
      order: order.id,
      product: item.product,
      productName: item.name,
      quantity: item.quantity,
      price: item.totalPrice,
      totalPrice: item.totalPrice,
      serviceSnapshot: item.snapshot
    })
  }
  await db.laundry_order.create({
    orderId: order.id,
    store: ids.stores[0],
    tenantId: ids.tenants[0],
    ...laundry
  })
  for (const payment of payments) {
    await db.transaction.create({
      order: order.id,
      tenantId: ids.tenants[0],
      typePayment: payment.method || 'CASH',
      amount: payment.amount,
      createdAt: new Date(payment.at),
      updatedAt: new Date(payment.at)
    })
  }
  return order
}

beforeAll(async () => {
  const tenant = await db.tenant.create({
    code: `rv6rpt-${RUN}`,
    name: 'RV6 Report',
    businessType: 'laundry'
  })
  ids.tenants.push(tenant.id)
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  const locationId = Number(rows[0].id)
  await db.location.create({
    id: locationId,
    store: locationId,
    tenantId: tenant.id,
    name: `RV6RPT_${locationId}_${RUN}`,
    status: 'active',
    businessType: 'laundry',
    timezone: TZ
  })
  ids.stores.push(locationId)
  const user = await db.user.create({
    userName: `rv6rpt_${locationId}_${RUN}`,
    email: `rv6rpt_${locationId}_${RUN}@t.test`,
    fullName: 'Admin Report',
    roleType: 'admin',
    userType: 'admin',
    store: locationId,
    tenantId: tenant.id,
    status: 'active'
  })
  ids.users.push(user.id)
  const token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: locationId },
    JWT_SECRET
  )
  auth = { Authorization: `Bearer ${token}` }

  const category = await db.category.create({
    name: `RV6RPT_${RUN}`,
    status: 'active',
    tenantId: tenant.id
  })
  ids.categories.push(category.id)
  productA = await db.product.create({
    nameProduct: `Cuci Kering ${RUN}`,
    category: category.id,
    price: 7000,
    tenantId: tenant.id,
    status: 'active'
  })
  productB = await db.product.create({
    nameProduct: `Bed Cover ${RUN}`,
    category: category.id,
    price: 25000,
    tenantId: tenant.id,
    status: 'active'
  })
  ids.products.push(productA.id, productB.id)

  const todayStr = getStoreLocalDate(TZ)
  const todayStart = getStoreDayBounds(todayStr, TZ).start.getTime()
  const todayReceived = new Date(todayStart + 3600000)
  const oldReceived = new Date(todayStart - 10 * 86400000 + 3600000)

  orderReady = await createOrder({
    at: todayReceived,
    paymentStatus: 'partially_paid',
    totalPrice: 100000,
    items: [
      {
        product: productA.id,
        name: productA.nameProduct,
        quantity: 4.5,
        totalPrice: 35000,
        snapshot: {
          serviceId: productA.id,
          name: productA.nameProduct,
          type: 'kiloan',
          unit: 'kg',
          channel: 'full',
          billQty: 5
        }
      }
    ],
    laundry: {
      processStatus: 'READY',
      receivedAt: todayReceived,
      readyAt: new Date(todayReceived.getTime() + 3600000),
      dueAt: new Date(todayReceived.getTime() + 86400000)
    },
    payments: [{ amount: 40000, at: todayReceived }]
  })

  orderSelf = await createOrder({
    at: new Date(todayReceived.getTime() + 60000),
    paymentStatus: 'paid',
    totalPrice: 24000,
    items: [
      {
        product: productB.id,
        name: productB.nameProduct,
        quantity: 2,
        totalPrice: 24000,
        snapshot: {
          serviceId: productB.id,
          name: productB.nameProduct,
          type: 'satuan',
          unit: 'pcs',
          channel: 'self',
          billQty: 2
        }
      }
    ],
    laundry: {
      processStatus: 'PICKED_UP',
      receivedAt: new Date(todayReceived.getTime() + 60000),
      pickedUpAt: new Date(todayReceived.getTime() + 90000),
      readyAt: new Date(todayReceived.getTime() + 90000)
    },
    payments: [{ amount: 24000, at: new Date(todayReceived.getTime() + 60000) }]
  })

  orderOld = await createOrder({
    at: oldReceived,
    paymentStatus: 'paid',
    totalPrice: 7000,
    items: [
      {
        product: productA.id,
        name: productA.nameProduct,
        quantity: 1,
        totalPrice: 7000,
        snapshot: {
          serviceId: productA.id,
          name: productA.nameProduct,
          type: 'kiloan',
          unit: 'kg',
          channel: 'full',
          billQty: 1
        }
      }
    ],
    laundry: {
      processStatus: 'PICKED_UP',
      receivedAt: oldReceived,
      pickedUpAt: new Date(oldReceived.getTime() + 60000),
      readyAt: new Date(oldReceived.getTime() + 60000)
    },
    payments: [{ amount: 7000, at: oldReceived }]
  })
})

afterAll(async () => {
  await db.transaction.destroy({ where: { order: ids.orders }, force: true })
  await db.order_item.destroy({ where: { order: ids.orders }, force: true })
  await db.laundry_order.destroy({ where: { orderId: ids.orders }, force: true })
  await db.order.destroy({ where: { id: ids.orders }, force: true })
  await db.product.destroy({ where: { id: ids.products }, force: true })
  await db.category.destroy({ where: { id: ids.categories }, force: true })
  await db.user.destroy({ where: { id: ids.users }, force: true })
  await db.location.destroy({ where: { id: ids.stores }, force: true })
  await db.tenant.destroy({ where: { id: ids.tenants }, force: true })
})

describe('RV6-13 / BA-14 laporan laundry', () => {
  test('memfilter order di SQL dan tidak memuat semua order ke Node', async () => {
    const findAll = jest.spyOn(db.order, 'findAll')
    let findAllCalls = 0
    let res
    try {
      res = await request(app).get(`/laundry/report?store=${ids.stores[0]}`).set(auth)
      findAllCalls = findAll.mock.calls.length
    } finally {
      findAll.mockRestore()
    }
    expect(res.status).toBe(200)
    expect(findAllCalls).toBe(0)

    const todayStr = getStoreLocalDate(TZ)
    const data = res.body.data
    expect(data.summary).toEqual({
      todayOrders: 2,
      todayKg: 5,
      todayPayments: 64000,
      todayRefunds: 0,
      todaySelf: 1,
      todaySelfOmzet: 24000,
      unpaidCount: 1,
      unpaidAmount: 60000,
      readyCount: 1
    })
    expect(data.daily).toHaveLength(7)
    expect(data.daily[0].date).toBe(shiftDateString(todayStr, -6))
    expect(data.daily[6]).toEqual({ date: todayStr, orders: 2, kg: 5, omzet: 64000, refunds: 0 })
    expect(data.daily.slice(0, 6).every((d) => d.orders === 0 && d.kg === 0 && d.omzet === 0 && d.refunds === 0)).toBe(true)
    expect(data.perService).toEqual([
      { serviceId: productA.id, name: productA.nameProduct, unit: 'kg', qty: 6, omzet: 42000 },
      { serviceId: productB.id, name: productB.nameProduct, unit: 'pcs', qty: 2, omzet: 24000 }
    ])
    expect(data.notPickedUp.map((o) => o.id)).toEqual([orderReady.id])
    expect(data.notPickedUp[0]).toMatchObject({
      orderNo: orderReady.orderNumber,
      total: 100000,
      paid: 40000,
      remaining: 60000,
      paymentStatus: 'partial',
      processStatus: 'READY'
    })
    expect(data.unpaid.map((o) => o.id)).toEqual([orderReady.id])
    expect(data.unpaid[0].remaining).toBe(60000)
    expect(data.notPickedUp.some((o) => o.id === orderSelf.id || o.id === orderOld.id)).toBe(false)
  })
})
