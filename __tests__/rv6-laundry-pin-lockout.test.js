process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// BA-06: the laundry owner PIN used to approve a cancel after processing had
// no attempt limit. It now shares the salon owner-PIN lockout: 5 wrong PINs
// lock that outlet for 15 minutes and any PIN (even the right one) gets
// 423 OWNER_PIN_LOCKED with the time left.
const bcrypt = require('bcrypt')
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`
const MAX_FAILURES = 5
const PIN = '2580'
const WRONG = '9999'
const created = { tenants: [], stores: [], users: [], orders: [] }
let tenant
let seq = 0

const nextLocationId = async () => {
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  return Number(rows[0].id)
}

const makeStore = async (name, pin = PIN) => {
  const id = await nextLocationId()
  const store = await db.location.create({
    id,
    store: id,
    name: `${name}_${RUN}`,
    status: 'active',
    businessType: 'laundry',
    tenantId: tenant.id,
    timezone: 'Asia/Jakarta',
    laundrySettings: {
      serviceModel: 'hybrid',
      minDpPercent: 20,
      storageDays: 30,
      ...(pin ? { ownerPinHash: await bcrypt.hash(pin, 4) } : {})
    }
  })
  created.stores.push(store.id)
  return store
}

const makeAdmin = async (store) => {
  const user = await db.user.create({
    userName: `rv68_${store.id}_${RUN}`,
    email: `rv68_${store.id}_${RUN}@test.com`,
    fullName: `Admin ${store.name}`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  created.users.push(user.id)
  const token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  return { Authorization: `Bearer ${token}` }
}

const makeWashingOrder = async (store) => {
  const order = await db.order.create({
    orderNumber: `RV68-${RUN}-${++seq}`,
    store: store.id,
    totalPrice: 0,
    totalQuantity: 1,
    status: 'pending',
    paymentStatus: 'unpaid'
  })
  created.orders.push(order.id)
  await db.laundry_order.create({
    tenantId: tenant.id,
    store: store.id,
    orderId: order.id,
    processStatus: 'WASHING',
    receivedAt: new Date()
  })
  return order
}

const cancel = (auth, orderId, storeId, approverPin) =>
  request(app)
    .post(`/laundry/order/${orderId}/cancel`)
    .set(auth)
    .send({ store: storeId, reason: 'uji batas PIN owner', approverPin })

const rawSettings = async (store) =>
  (await db.location.findByPk(store.id)).getDataValue('laundrySettings')

beforeAll(async () => {
  tenant = await db.tenant.create({
    code: `rv68-${RUN}`,
    name: `RV68 ${RUN}`,
    businessType: 'laundry',
    status: 'active'
  })
  created.tenants.push(tenant.id)
})

afterAll(async () => {
  await db.laundry_status_history.destroy({
    where: { laundryOrderId: (await db.laundry_order.findAll({ where: { orderId: created.orders }, attributes: ['id'] })).map((r) => r.id) },
    force: true
  })
  await db.laundry_order.destroy({ where: { orderId: created.orders }, force: true })
  await db.transaction.destroy({ where: { order: created.orders }, force: true })
  await db.order_item.destroy({ where: { order: created.orders }, force: true })
  await db.order.destroy({ where: { id: created.orders }, force: true })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where: { id: created.stores }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

test('5 wrong PINs lock the outlet; even the right PIN is 423 until the lock expires', async () => {
  const store = await makeStore('LOCK')
  const auth = await makeAdmin(store)
  const order = await makeWashingOrder(store)

  for (let i = 0; i < MAX_FAILURES - 1; i += 1) {
    const res = await cancel(auth, order.id, store.id, WRONG)
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('INVALID_OWNER_PIN')
  }
  const fifth = await cancel(auth, order.id, store.id, WRONG)
  expect(fifth.status).toBe(423)
  expect(fifth.body.code).toBe('OWNER_PIN_LOCKED')
  expect(fifth.body.details.retryAfterSec).toBeGreaterThan(0)
  expect(fifth.body.details.retryAfterSec).toBeLessThanOrEqual(15 * 60)

  const lockedRight = await cancel(auth, order.id, store.id, PIN)
  expect(lockedRight.status).toBe(423)
  expect(lockedRight.body.code).toBe('OWNER_PIN_LOCKED')
  expect(lockedRight.body.message).toMatch(/menit/)

  const settings = await rawSettings(store)
  await db.location.update(
    { laundrySettings: { ...settings, ownerPinLockedUntil: new Date(Date.now() - 1000).toISOString() } },
    { where: { id: store.id } }
  )
  const afterExpiry = await cancel(auth, order.id, store.id, PIN)
  expect(afterExpiry.status).toBe(200)
  const fresh = await rawSettings(store)
  expect(fresh.ownerPinFailures).toBe(0)
  expect(fresh.ownerPinLockedUntil).toBeNull()
})

test(`${MAX_FAILURES} wrong PINs in parallel are all counted and lock once`, async () => {
  const store = await makeStore('PARALLEL')
  const auth = await makeAdmin(store)
  const order = await makeWashingOrder(store)

  const results = await Promise.all(
    Array.from({ length: MAX_FAILURES }, () => cancel(auth, order.id, store.id, WRONG))
  )
  expect(results.map((r) => r.status).sort()).toEqual([403, 403, 403, 403, 423])
  expect((await cancel(auth, order.id, store.id, PIN)).status).toBe(423)
})

test('a right PIN resets consecutive failures; the next 5 wrong lock again', async () => {
  const store = await makeStore('RESET')
  const auth = await makeAdmin(store)
  const first = await makeWashingOrder(store)
  const second = await makeWashingOrder(store)

  for (let i = 0; i < MAX_FAILURES - 1; i += 1) {
    expect((await cancel(auth, first.id, store.id, WRONG)).status).toBe(403)
  }
  expect((await cancel(auth, first.id, store.id, PIN)).status).toBe(200)

  for (let i = 0; i < MAX_FAILURES - 1; i += 1) {
    expect((await cancel(auth, second.id, store.id, WRONG)).status).toBe(403)
  }
  expect((await cancel(auth, second.id, store.id, WRONG)).status).toBe(423)
})

test('the lockout is per outlet and an outlet without a PIN still says OWNER_PIN_NOT_SET', async () => {
  const lockedStore = await makeStore('PER_A')
  const otherStore = await makeStore('PER_B')
  const noPinStore = await makeStore('NO_PIN', null)
  const lockedAuth = await makeAdmin(lockedStore)
  const otherAuth = await makeAdmin(otherStore)
  const noPinAuth = await makeAdmin(noPinStore)
  const lockedOrder = await makeWashingOrder(lockedStore)
  const otherOrder = await makeWashingOrder(otherStore)
  const noPinOrder = await makeWashingOrder(noPinStore)

  for (let i = 0; i < MAX_FAILURES; i += 1) {
    await cancel(lockedAuth, lockedOrder.id, lockedStore.id, WRONG)
  }
  expect((await cancel(lockedAuth, lockedOrder.id, lockedStore.id, PIN)).status).toBe(423)
  expect((await cancel(otherAuth, otherOrder.id, otherStore.id, PIN)).status).toBe(200)

  const missing = await cancel(noPinAuth, noPinOrder.id, noPinStore.id, PIN)
  expect(missing.status).toBe(422)
  expect(missing.body.code).toBe('OWNER_PIN_NOT_SET')
})
