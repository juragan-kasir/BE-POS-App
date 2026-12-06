process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { normalizePaymentMethod } = require('../api/service/canonicalPayment')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// Batch B: GET /cash-register/z-report/:id carries data.reconciliation =
// { window, sales: { eligible, createdOutsideWindow, excluded[] }, expenses,
// movements } so /cash-register/history/detail can explain every figure.
//
// G-04 (DR-23 §I, BR-CASH-010): sales use register attribution. An order
// counts for the register that took its first payment inside the shift,
// whoever created it, and the method split reads the ledger rows booked to
// the register. So eligible.total equals summary.totalSales and the method
// split equals summary payments, also with two cashiers on one drawer.

const SUFFIX = Date.now()

let store = null
let storeOther = null
let opener = null
let otherCashier = null
let adminToken = null
let register = null
let emptyRegister = null
let parallelRegister = null

// Fixed register window: 10:00:00Z .. 10:05:00Z on 2026-09-12.
const OPENED_AT = new Date('2026-09-12T10:00:00.000Z')
const CLOSED_AT = new Date('2026-09-12T10:05:00.000Z')
const at = (ms) => new Date(OPENED_AT.getTime() + ms)

const AMT_CASH = 27750
const AMT_QRIS = 27750
const AMT_EWALLET = 55500
const AMT_BIG = 99999999999999 // 15 digits: exact under Number.MAX_SAFE_INTEGER
const AMT_EDGE = 1000
const AMT_OTHER_CASHIER = 27750
const AMT_BEFORE_OPEN = 27750
const AMT_REFUNDED = 27750
const ELIGIBLE_NAMES = ['CASH', 'QRIS', 'EWALLET', 'BIG', 'EDGE_OPEN', 'OTHER_CASHIER', 'BEFORE_OPEN', 'REFUNDED']
const ELIGIBLE_TOTAL =
  AMT_CASH + AMT_QRIS + AMT_EWALLET + AMT_BIG + AMT_EDGE + AMT_OTHER_CASHIER + AMT_BEFORE_OPEN + AMT_REFUNDED
// The refund row nets the refunded sale's cash out of the method split.
const CASH_LEDGER = AMT_CASH + AMT_BIG + AMT_EDGE + AMT_OTHER_CASHIER + AMT_BEFORE_OPEN

const orderIds = {}
constTxIds = []
const expenseIds = {}

async function mkOrder(name, overrides) {
  const row = await db.order.create({
    orderNumber: `ZREC-${name}-${SUFFIX}`,
    store: store.id,
    status: 'served',
    paymentStatus: 'unpaid',
    source: 'pos',
    totalPrice: 0,
    ...overrides
  })
  orderIds[name] = row.id
  return row
}

async function mkTx(orderId, typePayment, amount, { registerId, createdAt } = {}) {
  const row = await db.transaction.create({
    order: orderId,
    typePayment: normalizePaymentMethod(typePayment),
    amount,
    cashRegisterId: registerId === undefined ? register.id : registerId,
    createdAt: createdAt || at(150000),
    updatedAt: createdAt || at(150000)
  })
  constTxIds.push(row.id)
  return row
}

async function mkExpense(name, overrides) {
  const row = await db.expense.create({
    expenseNumber: `ZREC-EXP-${name}-${SUFFIX}`,
    store: store.id,
    amount: 0,
    date: at(120000),
    paymentMethod: 'cash',
    status: 'approved',
    ...overrides
  })
  expenseIds[name] = row.id
  return row
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `ZREC_STORE_${SUFFIX}` }))
  storeOther = await db.location.create(await withTestTenant({ name: `ZREC_STORE_OTHER_${SUFFIX}` }))

  opener = await db.user.create({
    userName: `zrec_opener_${SUFFIX}`,
    roleType: 'admin',
    store: store.id,
    password: 'x'
  })
  otherCashier = await db.user.create({
    userName: `zrec_cashier_${SUFFIX}`,
    roleType: 'kasir',
    store: store.id,
    password: 'x'
  })
  adminToken = await signSessionToken(
    { id: opener.id, userName: opener.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )

  register = await db.cashRegister.create({
    store: store.id,
    user: opener.id,
    shift: 1,
    openingBalance: 200000,
    closingBalance: 200000,
    status: 'closed',
    openedAt: OPENED_AT,
    closedAt: CLOSED_AT
  })
  emptyRegister = await db.cashRegister.create({
    store: store.id,
    user: opener.id,
    shift: 2,
    openingBalance: 50000,
    closingBalance: 50000,
    status: 'closed',
    openedAt: at(3600000),
    closedAt: at(3660000)
  })

  // Another cashier's drawer open over the same window.
  parallelRegister = await db.cashRegister.create({
    store: store.id,
    user: otherCashier.id,
    shift: 3,
    openingBalance: 0,
    closingBalance: 0,
    status: 'closed',
    openedAt: OPENED_AT,
    closedAt: CLOSED_AT
  })

  // ---- eligible sales (first payment taken by this register in-window) ----
  const o1 = await mkOrder('CASH', {
    createdBy: opener.id,
    createdAt: at(60000),
    paymentStatus: 'paid',
    paymentMethod: 'cash',
    totalPrice: AMT_CASH
  })
  await mkTx(o1.id, 'cash', AMT_CASH)

  const o2 = await mkOrder('QRIS', {
    createdBy: opener.id,
    createdAt: at(120000),
    paymentStatus: 'paid',
    paymentMethod: 'qris',
    totalPrice: AMT_QRIS
  })
  await mkTx(o2.id, 'qris', AMT_QRIS)

  const o3 = await mkOrder('EWALLET', {
    createdBy: opener.id,
    createdAt: at(180000),
    paymentStatus: 'paid',
    paymentMethod: 'e-wallet',
    totalPrice: AMT_EWALLET
  })
  await mkTx(o3.id, 'e-wallet', AMT_EWALLET, { createdAt: at(181000) })

  const o11 = await mkOrder('BIG', {
    createdBy: opener.id,
    createdAt: at(240000),
    paymentStatus: 'paid',
    paymentMethod: 'cash',
    totalPrice: AMT_BIG
  })
  await mkTx(o11.id, 'cash', AMT_BIG, { createdAt: at(241000) })

  // createdAt exactly at openedAt boundary → inside window (>=).
  const o12 = await mkOrder('EDGE_OPEN', {
    createdBy: opener.id,
    createdAt: new Date(OPENED_AT.getTime()),
    paymentStatus: 'paid',
    paymentMethod: 'cash',
    totalPrice: AMT_EDGE
  })
  await mkTx(o12.id, 'cash', AMT_EDGE)

  // G-04: rung up by a second cashier on the same drawer → counts.
  const oOther = await mkOrder('OTHER_CASHIER', {
    createdBy: otherCashier.id,
    createdAt: at(90000),
    paymentStatus: 'paid',
    paymentMethod: 'cash',
    totalPrice: AMT_OTHER_CASHIER
  })
  await mkTx(oOther.id, 'cash', AMT_OTHER_CASHIER)

  // QR order placed before the drawer opened, paid here → counts, and is
  // listed as created outside the window.
  const oBefore = await mkOrder('BEFORE_OPEN', {
    createdBy: null,
    source: 'qr',
    createdAt: new Date(OPENED_AT.getTime() - 1000),
    paymentStatus: 'paid',
    paymentMethod: 'cash',
    totalPrice: AMT_BEFORE_OPEN
  })
  await mkTx(oBefore.id, 'cash', AMT_BEFORE_OPEN, { createdAt: at(30000) })

  // Refunded after the sale: the gross sale stays, the refund row nets the
  // method split (completedSaleSql, like the X/Z report).
  const oRefunded = await mkOrder('REFUNDED', {
    createdBy: opener.id,
    createdAt: at(60000),
    paymentStatus: 'refunded',
    status: 'served',
    paymentMethod: 'cash',
    totalPrice: AMT_REFUNDED
  })
  await mkTx(oRefunded.id, 'cash', AMT_REFUNDED, { createdAt: at(70000) })
  await mkTx(oRefunded.id, 'cash', -AMT_REFUNDED, { createdAt: at(200000) })

  // ---- excluded sales ----
  await mkOrder('UNPAID', {
    createdBy: opener.id,
    createdAt: at(60000),
    paymentStatus: 'unpaid',
    status: 'preparing',
    paymentMethod: 'qris',
    totalPrice: 27750
  })
  await mkOrder('CANCELLED', {
    createdBy: opener.id,
    createdAt: at(60000),
    paymentStatus: 'unpaid',
    status: 'cancelled',
    paymentMethod: 'cash',
    totalPrice: 27750
  })
  // Rung up by the opener but paid at the other drawer → counts there.
  const oOtherReg = await mkOrder('OTHER_REGISTER', {
    createdBy: opener.id,
    createdAt: at(60000),
    paymentStatus: 'paid',
    status: 'served',
    paymentMethod: 'cash',
    totalPrice: 27750
  })
  await mkTx(oOtherReg.id, 'cash', 27750, { registerId: parallelRegister.id, createdAt: at(70000) })
  // Created and paid after close at the other drawer → in no population.
  const oAfter = await mkOrder('AFTER_CLOSE', {
    createdBy: opener.id,
    createdAt: new Date(CLOSED_AT.getTime() + 60000),
    paymentStatus: 'paid',
    status: 'served',
    paymentMethod: 'cash',
    totalPrice: 27750
  })
  await mkTx(oAfter.id, 'cash', 27750, {
    registerId: parallelRegister.id,
    createdAt: new Date(CLOSED_AT.getTime() + 61000)
  })
  // other store: must appear nowhere.
  await db.order.create({
    orderNumber: `ZREC-OTHERSTORE-${SUFFIX}`,
    store: storeOther.id,
    createdBy: opener.id,
    createdAt: at(60000),
    paymentStatus: 'paid',
    status: 'served',
    source: 'pos',
    paymentMethod: 'cash',
    totalPrice: 99999
  })

  // ---- expenses ----
  // approved cash in-window, recorded by ANOTHER cashier → still included
  // (existing contract has no createdBy filter on cash expenses).
  await mkExpense('CASH_OK', {
    createdBy: otherCashier.id,
    createdAt: at(120000),
    amount: 15000
  })
  await mkExpense('NON_CASH', {
    createdBy: opener.id,
    createdAt: at(120000),
    paymentMethod: 'e-wallet',
    amount: 20000
  })
  await mkExpense('PENDING', {
    createdBy: opener.id,
    createdAt: at(120000),
    status: 'pending',
    amount: 30000
  })
  await mkExpense('OUT_WINDOW', {
    createdBy: opener.id,
    createdAt: new Date(CLOSED_AT.getTime() + 60000),
    amount: 40000
  })
  await db.expense.create({
    expenseNumber: `ZREC-EXP-OTHERSTORE-${SUFFIX}`,
    store: storeOther.id,
    amount: 77777,
    date: at(120000),
    createdAt: at(120000),
    paymentMethod: 'cash',
    status: 'approved'
  })

  // ---- cash movements ----
  await db.cashMovement.create({
    store: store.id,
    cashRegisterId: register.id,
    type: 'cash_in',
    reasonCode: 'correction',
    amount: 5000,
    status: 'active',
    createdBy: opener.id
  })
  await db.cashMovement.create({
    store: store.id,
    cashRegisterId: register.id,
    type: 'cash_out',
    reasonCode: 'petty_cash',
    amount: 2000,
    status: 'active',
    createdBy: opener.id
  })
})

afterAll(async () => {
  await db.transaction.destroy({ where: { id: constTxIds }, force: true }).catch(() => {})
  await db.order.destroy({ where: { store: [store?.id, storeOther?.id].filter(Boolean) }, force: true }).catch(() => {})
  await db.expense.destroy({ where: { store: [store?.id, storeOther?.id].filter(Boolean) }, force: true }).catch(() => {})
  await db.cashMovement.destroy({ where: { cashRegisterId: [register?.id, emptyRegister?.id].filter(Boolean) }, force: true }).catch(() => {})
  await db.cashRegister.destroy({ where: { id: [register?.id, emptyRegister?.id, parallelRegister?.id].filter(Boolean) }, force: true }).catch(() => {})
  await db.user.destroy({ where: { id: [opener?.id, otherCashier?.id].filter(Boolean) }, force: true }).catch(() => {})
  await db.location.destroy({ where: { id: [store?.id, storeOther?.id].filter(Boolean) }, force: true }).catch(() => {})
})

async function zReport(id, token = adminToken) {
  return request(app)
    .get(`/cash-register/z-report/${id}`)
    .set('Authorization', `Bearer ${token}`)
}

describe('Batch B + G-04 — register reconciliation contract', () => {
  test('R1 — z-report exposes a reconciliation block', async () => {
    const res = await zReport(register.id)
    expect(res.status).toBe(200)
    expect(res.body.data.reconciliation).toBeDefined()
  })

  test('R2 — eligible sales are every order this register settled in-window, whoever created it', async () => {
    const res = await zReport(register.id)
    const eligible = res.body.data.reconciliation.sales.eligible
    expect(eligible.count).toBe(ELIGIBLE_NAMES.length)
    expect(eligible.total).toBe(ELIGIBLE_TOTAL)
    expect(new Set(eligible.orderIds).size).toBe(ELIGIBLE_NAMES.length)
    for (const name of ELIGIBLE_NAMES) {
      expect(eligible.orderIds).toContain(orderIds[name])
    }
  })

  test('R3 — the method split is the ledger rows booked to the register', async () => {
    const res = await zReport(register.id)
    const byMethod = res.body.data.reconciliation.sales.eligible.byPaymentMethod
    const byType = Object.fromEntries(byMethod.map((r) => [r.type, r]))
    expect(byType.CASH.amount).toBe(CASH_LEDGER)
    expect(byType.QRIS.amount).toBe(AMT_QRIS)
    expect(byType.E_WALLET.amount).toBe(AMT_EWALLET)
    // CASH, BIG, EDGE_OPEN, OTHER_CASHIER, BEFORE_OPEN, REFUNDED.
    expect(byType.CASH.orders).toBe(6)
  })

  test('R3b — G-04: one population on the screen (sales, methods and drawer agree)', async () => {
    const res = await zReport(register.id)
    const { summary, payments, reconciliation } = res.body.data
    expect(reconciliation.sales.eligible.total).toBe(Number(summary.totalSales))
    expect(reconciliation.sales.eligible.count).toBe(summary.totalTransactions)
    const paid = Object.fromEntries(payments.map((p) => [p.type, Number(p.amount)]))
    const split = Object.fromEntries(
      reconciliation.sales.eligible.byPaymentMethod.map((r) => [r.type, r.amount])
    )
    expect(split).toEqual(paid)
    expect(split.CASH).toBe(summary.totalCashPayment)
  })

  test('R4 — every in-window order outside the sales carries one reason code', async () => {
    const res = await zReport(register.id)
    const { sales } = res.body.data.reconciliation
    const byCode = Object.fromEntries(sales.excluded.map((r) => [r.code, r]))
    expect(byCode.UNPAID.orderIds).toEqual([orderIds.UNPAID])
    expect(byCode.CANCELLED_VOID.orderIds).toEqual([orderIds.CANCELLED])
    expect(byCode.OTHER_REGISTER.orderIds).toEqual([orderIds.OTHER_REGISTER])
    // Opener-based buckets are gone: other cashiers and refunds count.
    expect(Object.keys(byCode).sort()).toEqual(['CANCELLED_VOID', 'OTHER_REGISTER', 'UNPAID'])
    const eligibleIds = new Set(sales.eligible.orderIds)
    for (const bucket of sales.excluded) {
      for (const id of bucket.orderIds) {
        expect(eligibleIds.has(id)).toBe(false)
      }
    }
    const everywhere = [...sales.eligible.orderIds, ...sales.excluded.flatMap((b) => b.orderIds)]
    expect(everywhere).not.toContain(orderIds.AFTER_CLOSE)
  })

  test('R4b — orders created before the window but paid in it are listed apart', async () => {
    const res = await zReport(register.id)
    const outside = res.body.data.reconciliation.sales.createdOutsideWindow
    expect(outside).toEqual({
      count: 1,
      total: AMT_BEFORE_OPEN,
      orderIds: [orderIds.BEFORE_OPEN]
    })
  })

  test('R5 — cash expenses reconcile with the displayed total and exclusions are explicit', async () => {
    const res = await zReport(register.id)
    const rec = res.body.data.reconciliation.expenses
    expect(rec.includedCash.total).toBe(15000)
    expect(rec.includedCash.total).toBe(res.body.data.summary.totalExpenses)
    const byCode = Object.fromEntries(rec.excluded.map((r) => [r.code, r]))
    expect(byCode.NON_CASH_METHOD.total).toBe(20000)
    expect(byCode.NOT_APPROVED.total).toBe(30000)
    expect(byCode.OUTSIDE_WINDOW.total).toBe(40000)
  })

  test('R6 — cash movements are broken down', async () => {
    const res = await zReport(register.id)
    const movements = res.body.data.reconciliation.movements
    expect(movements.cashIn).toMatchObject({ count: 1, total: 5000 })
    expect(movements.cashOut).toMatchObject({ count: 1, total: 2000 })
  })

  test('R7 — other-store records never leak into any population', async () => {
    const res = await zReport(register.id)
    const rec = res.body.data.reconciliation
    expect(rec.sales.eligible.total).toBe(ELIGIBLE_TOTAL)
    expect(rec.expenses.includedCash.total).toBe(15000)
    const allSalesIds = [
      ...rec.sales.eligible.orderIds,
      ...rec.sales.excluded.flatMap((b) => b.orderIds)
    ]
    const otherStoreOrder = await db.order.findOne({
      where: { orderNumber: `ZREC-OTHERSTORE-${SUFFIX}` }
    })
    expect(allSalesIds).not.toContain(otherStoreOrder.id)
  })

  test('R8 — empty register reconciles to zero without errors', async () => {
    const res = await zReport(emptyRegister.id)
    expect(res.status).toBe(200)
    const rec = res.body.data.reconciliation
    expect(rec.sales.eligible).toMatchObject({ count: 0, total: 0 })
    expect(rec.expenses.includedCash).toMatchObject({ count: 0, total: 0 })
  })

  test('R9 — BIGINT amounts survive aggregation exactly', async () => {
    const res = await zReport(register.id)
    expect(res.body.data.reconciliation.sales.eligible.total).toBe(ELIGIBLE_TOTAL)
  })

  test('R10 — cross-store access stays forbidden', async () => {
    const otherAdmin = await db.user.create({
      userName: `zrec_other_admin_${SUFFIX}`,
      roleType: 'admin',
      store: storeOther.id,
      password: 'x'
    })
    const otherToken = await signSessionToken(
      { id: otherAdmin.id, userName: otherAdmin.userName, roleType: 'admin', store: storeOther.id },
      JWT_SECRET
    )
    const res = await zReport(register.id, otherToken)
    expect(res.status).toBe(403)
    await db.user.destroy({ where: { id: otherAdmin.id }, force: true })
  })
})
