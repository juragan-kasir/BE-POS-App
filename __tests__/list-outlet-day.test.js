process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// A list filtered by day means the outlet's day. Read on the server's clock, a
// sale made just after midnight went missing from today and showed up under
// yesterday. The outlet is in Jayapura (UTC+9), so this fails on a server in
// UTC and on a developer's machine in WIB alike.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const S = Date.now()
const DAY = '2026-03-10'
const NEXT = '2026-03-11'
// First and last minute of DAY at the outlet, and the minutes around it.
const AT = {
  before: '2026-03-09T23:59:30+09:00',
  first: '2026-03-10T00:00:30+09:00',
  last: '2026-03-10T23:59:30+09:00',
  after: '2026-03-11T00:00:30+09:00'
}
const LISTS = {
  order: ['/order/get-orders', (key) => ({ orderNumber: `LOD-${key}-${S}`, status: 'paid', paymentStatus: 'paid', subTotal: 1, discountAmount: 0, totalQuantity: 1, totalPrice: 1, paymentMethod: 'cash' }), 'orderNumber'],
  sales_return: ['/sales-return/get-all', (key, order) => ({ order, returnNumber: `LOD-${key}-${S}`, status: 'pending' }), 'returnNumber'],
  stock_transfer: ['/pos/transfer-history', (key) => ({ transferNumber: `LOD-${key}-${S}`, fromStore: store.id, toStore: store.id }), 'transferNumber'],
  stock_history: ['/stock-history/get-all', (key) => ({ referenceType: 'sale', quantityBefore: 2, quantityChange: -1, quantityAfter: 1, notes: `LOD-${key}-${S}` }), 'notes'],
  purchase_return: ['/purchase-return/get-all', (key) => ({ purchaseOrder, returnNumber: `LOD-${key}-${S}`, status: 'pending' }), 'returnNumber']
}
let store, token, purchaseOrder

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `LOD_${S}`, status: 'active', timezone: 'Asia/Jayapura' }))
  const userName = `lod_${S}`
  const user = await db.user.create({
    userName, email: `${userName}@test.com`, fullName: userName, roleType: 'admin', userType: 'admin', store: store.id, status: 'active'
  })
  token = signSessionToken({ id: user.id, userName, roleType: 'admin', store: store.id }, SECRET)
  purchaseOrder = (await db.purchase_order.create({ orderNumber: `LOD-PO-${S}`, store: store.id, status: 'ordered' })).id
  for (const [key, at] of Object.entries(AT)) {
    let order
    for (const [model, [, values]] of Object.entries(LISTS)) {
      const row = await db[model].create({ ...values(key, order), store: store.id })
      if (model === 'order') order = row.id
      await db.sequelize.query(`UPDATE "${db[model].tableName}" SET "createdAt" = :at WHERE id = :id`, { replacements: { at, id: row.id } })
    }
  }
})

afterAll(async () => {
  for (const model of ['sales_return', 'order', 'stock_history', 'purchase_return', 'purchase_order']) {
    await db[model].destroy({ where: { store: store.id }, force: true })
  }
  await db.stock_transfer.destroy({ where: { fromStore: store.id }, force: true })
  await db.user.destroy({ where: { store: store.id }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

describe.each(Object.entries(LISTS))('%s', (model, [url, , number]) => {
  const keys = async (query) => {
    const res = await request(app).get(url).query({ store: store.id, ...query }).set('Authorization', `Bearer ${await token}`)
    expect(res.status).toBe(200)
    return res.body.data.map((r) => r[number].split('-')[1]).sort()
  }

  test('a range covers whole days at the outlet', async () => {
    expect(await keys({ startDate: DAY, endDate: DAY })).toEqual(['first', 'last'])
    expect(await keys({ startDate: DAY, endDate: NEXT })).toEqual(['after', 'first', 'last'])
  })

  test('without dates everything is listed', async () => {
    expect(await keys({})).toEqual(['after', 'before', 'first', 'last'])
  })
})

test('the order list of one day', async () => {
  const res = await request(app).get('/order/get-orders').query({ store: store.id, date: DAY }).set('Authorization', `Bearer ${await token}`)
  expect(res.body.data.map((o) => o.orderNumber.split('-')[1]).sort()).toEqual(['first', 'last'])
})
