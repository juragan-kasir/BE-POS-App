process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// G-19 (BA §35.10 part I / DR-23, finding P-5) — an order whose cached
// `paymentStatus = 'paid'` the ledger cannot explain is "unreconciled" and
// blocks cancel/void (409 ORDER_UNRECONCILED). There was no manual path to
// resolve it. This endpoint lets an owner/admin (elevated capability) state
// which record is true, with a reason and an audit trail:
//
//   accept_ledger     — the ledger is right; the cached `paid` is stale, so
//                       re-derive paymentStatus from the ledger (no money is
//                       invented). The order can then be cancelled/collected.
//   record_settlement — the money was really collected; backfill the missing
//                       settlement for the outstanding amount, attributed to
//                       the open register, so the ledger supports `paid`.

const unique = (prefix) => `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

const G = 100000

let store = null
let otherStore = null
let adminToken = null
let kasirToken = null
let otherAdminToken = null
let registerId = null

const auth = (token) => ({ Authorization: `Bearer ${token}` })

const reconcile = (token, body) =>
  request(app).put('/order/reconcile').set(auth(token)).send(body)

const updateStatus = (token, body) =>
  request(app).put('/order/update-status').set(auth(token)).send(body)

async function makeLegacyPaidOrder({ storeId = store.id, withSettlement = false } = {}) {
  const order = await db.order.create({
    orderNumber: unique('G19'),
    store: storeId,
    status: 'paid',
    paymentStatus: 'paid',
    subTotal: G,
    totalPrice: G,
    totalQuantity: 1,
    source: 'pos'
  })
  if (withSettlement) {
    await db.transaction.create({ order: order.id, typePayment: 'CASH', amount: G })
  }
  return order
}

const ledgerSum = async (orderId) =>
  Number((await db.transaction.sum('amount', { where: { order: orderId } })) || 0)

const auditFor = (orderId) =>
  db.auditLog.findAll({ where: { entity: 'order', entityId: String(orderId) }, order: [['id', 'ASC']] })

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('G19_STORE'), status: 'active' }))
  otherStore = await db.location.create(await withTestTenant({ name: unique('G19_OTHER'), status: 'active' }))

  const mkUser = async (roleType, storeId) =>
    db.user.create({
      userName: unique(`g19_${roleType}`),
      email: `${unique(`g19_${roleType}`)}@test.com`,
      roleType,
      userType: roleType,
      store: storeId,
      status: 'active'
    })
  const tokenFor = (u) =>
    signSessionToken({ id: u.id, userName: u.userName, roleType: u.roleType, store: u.store }, JWT_SECRET)

  adminToken = await tokenFor(await mkUser('admin', store.id))
  kasirToken = await tokenFor(await mkUser('kasir', store.id))
  otherAdminToken = await tokenFor(await mkUser('admin', otherStore.id))

  const openRes = await request(app)
    .post('/cash-register/open')
    .set(auth(adminToken))
    .send({ store: store.id, openingBalance: 0, shift: 1 })
  if (![200, 201].includes(openRes.status)) throw new Error('register setup failed: ' + JSON.stringify(openRes.body))
  registerId = openRes.body.data.id
})

afterAll(async () => {
  const ids = [store?.id, otherStore?.id].filter(Boolean)
  const orders = await db.order.findAll({ where: { store: ids }, paranoid: false, attributes: ['id'] })
  const orderIds = orders.map((o) => o.id)
  await db.transaction.destroy({ where: { order: orderIds }, force: true })
  await db.order_status.destroy({ where: { order: orderIds }, force: true })
  await db.accounting_outbox.destroy({ where: { referenceType: 'order', referenceId: orderIds } })
  await db.auditLog.destroy({
    where: { entity: 'order', entityId: orderIds.map(String) },
    force: true,
    __auditMaintenance: true
  })
  await db.order.destroy({ where: { id: orderIds }, force: true })
  await db.cashRegister.destroy({ where: { store: ids }, force: true })
  await db.user.destroy({ where: { store: ids }, force: true })
  await db.location.destroy({ where: { id: ids } })
})

describe('G-19 — manual reconciliation of a cached-paid the ledger cannot explain', () => {
  test('A. accept_ledger re-derives paymentStatus from the ledger and unblocks cancel', async () => {
    const order = await makeLegacyPaidOrder()
    expect(await ledgerSum(order.id)).toBe(0)

    const res = await reconcile(adminToken, {
      id: order.id,
      store: store.id,
      resolution: 'accept_ledger',
      reason: 'legacy paid flag, no cash collected'
    })
    expect(res.status).toBe(200)
    expect(res.body.data.resolution).toBe('accept_ledger')
    expect(res.body.data.paymentStatus).toBe('unpaid')
    expect(res.body.data.financialState).toBe('UNPAID')

    // No money is invented by accepting the ledger.
    expect(await ledgerSum(order.id)).toBe(0)
    const after = await db.order.findByPk(order.id)
    expect(after.paymentStatus).toBe('unpaid')

    // Before reconciliation the cancel was refused 409 ORDER_UNRECONCILED;
    // now the ledger agrees (nothing collected) so cancel proceeds.
    const cancel = await updateStatus(adminToken, {
      id: order.id,
      store: store.id,
      status: 'cancelled',
      reason: 'reconciled then cancelled'
    })
    expect(cancel.status).toBe(200)
    expect(cancel.body.data.status).toBe('cancelled')
  })

  test('B. record_settlement backfills the missing settlement for the outstanding amount', async () => {
    const order = await makeLegacyPaidOrder()
    expect(await ledgerSum(order.id)).toBe(0)

    const res = await reconcile(adminToken, {
      id: order.id,
      store: store.id,
      resolution: 'record_settlement',
      paymentMethod: 'cash',
      reason: 'cash was collected but legacy row was never written'
    })
    expect(res.status).toBe(200)
    expect(res.body.data.resolution).toBe('record_settlement')
    expect(res.body.data.paymentStatus).toBe('paid')
    expect(res.body.data.financialState).toBe('PAID')

    // The ledger now supports the cached paid, attributed to the open register.
    const rows = await db.transaction.findAll({ where: { order: order.id } })
    expect(rows).toHaveLength(1)
    expect(Number(rows[0].amount)).toBe(G)
    expect(Number(rows[0].cashRegisterId)).toBe(Number(registerId))

    // Money is now recorded, so a plain cancel is refused (void instead).
    const cancel = await updateStatus(adminToken, {
      id: order.id,
      store: store.id,
      status: 'cancelled',
      reason: 'should be refused'
    })
    expect(cancel.status).toBe(409)
    expect(cancel.body.code).toBe('CANCEL_REQUIRES_VOID')
  })

  test('C. a partial legacy collection is reconciled to exactly the outstanding amount', async () => {
    const order = await makeLegacyPaidOrder()
    // Legacy partial row: 40,000 collected against a 100,000 payable.
    await db.transaction.create({ order: order.id, typePayment: 'CASH', amount: 40000 })

    const res = await reconcile(adminToken, {
      id: order.id,
      store: store.id,
      resolution: 'record_settlement',
      paymentMethod: 'cash',
      reason: 'top up the missing remainder'
    })
    expect(res.status).toBe(200)
    expect(res.body.data.financialState).toBe('PAID')
    expect(await ledgerSum(order.id)).toBe(G)
  })

  test('D. refuses an order the ledger already supports (not unreconciled)', async () => {
    const order = await makeLegacyPaidOrder({ withSettlement: true })
    const res = await reconcile(adminToken, {
      id: order.id,
      store: store.id,
      resolution: 'accept_ledger',
      reason: 'nothing to reconcile'
    })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ORDER_NOT_UNRECONCILED')
    expect(await ledgerSum(order.id)).toBe(G)
    expect((await db.order.findByPk(order.id)).paymentStatus).toBe('paid')
  })

  test('E. requires an elevated capability (kasir is refused, nothing changes)', async () => {
    const order = await makeLegacyPaidOrder()
    const res = await reconcile(kasirToken, {
      id: order.id,
      store: store.id,
      resolution: 'accept_ledger',
      reason: 'kasir attempt'
    })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('FORBIDDEN')
    expect((await db.order.findByPk(order.id)).paymentStatus).toBe('paid')
    expect(await ledgerSum(order.id)).toBe(0)
  })

  test('F. requires a reason', async () => {
    const order = await makeLegacyPaidOrder()
    const res = await reconcile(adminToken, {
      id: order.id,
      store: store.id,
      resolution: 'accept_ledger',
      reason: '   '
    })
    expect(res.status).toBe(422)
    expect(res.body.code).toBe('REASON_REQUIRED')
    expect((await db.order.findByPk(order.id)).paymentStatus).toBe('paid')
  })

  test('G. is store-scoped: another store admin cannot reconcile the order', async () => {
    const order = await makeLegacyPaidOrder()
    const res = await reconcile(otherAdminToken, {
      id: order.id,
      store: otherStore.id,
      resolution: 'accept_ledger',
      reason: 'wrong store'
    })
    expect(res.status).toBe(404)
    expect((await db.order.findByPk(order.id)).paymentStatus).toBe('paid')
  })

  test('H. writes an audit trail with the resolution and reason', async () => {
    const order = await makeLegacyPaidOrder()
    const res = await reconcile(adminToken, {
      id: order.id,
      store: store.id,
      resolution: 'accept_ledger',
      reason: 'audited reconciliation'
    })
    expect(res.status).toBe(200)
    const audits = await auditFor(order.id)
    const row = audits.find((a) => String(a.description || '').toLowerCase().includes('reconcil'))
    expect(row).toBeTruthy()
    expect(row.newValues).toMatchObject({ resolution: 'accept_ledger' })
  })
})
