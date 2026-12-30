'use strict'
const { Op } = require('sequelize')
const db = require('../../db/models')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { FIELD_MAX } = require('../validation/fieldLimits')
const { STORE_CREDIT, normalizePaymentMethod, requireTenderReference } = require('./canonicalPayment')
const { enqueueAccountingJob } = require('./accountingOutboxService')
const { financialError } = require('./orderFinancials')
const { verifyOwnerPin } = require('./posOwnerPin')
const { resolveAttributedRegister } = require('./settlementAttribution')

// BR-CRD-001…005: Retail store credit (kas bon). What the customer still owes
// is one ledger row of the sale in the STORE_CREDIT tender plus one
// accounts_receivable row marked with TERM. The sale itself is an ordinary paid
// order, so revenue and stock count on the day of the sale; paying the debt
// later only moves money from Receivables to Cash or Bank.
const TERM = 'KASBON'
const STATUS = { UNPAID: 'UNPAID', PARTIAL: 'PARTIAL', PAID: 'PAID', CANCELLED: 'CANCELLED', WRITTEN_OFF: 'WRITTEN_OFF' }
// ar_payment rows that lower a debt without money coming in
const RETURN = 'RETURN'
const WRITE_OFF = 'WRITE_OFF'
const COLLECT_METHODS = ['CASH', 'BANK_TRANSFER', 'QRIS', 'E_WALLET', 'CARD']
const MAX_AMOUNT = 2147483647 // accounts_receivable amounts are INT4

const fail = financialError
const wholeRupiah = (value) => {
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value === '' ? NaN : value) : NaN
  return Number.isInteger(n) && n >= 0 && n <= MAX_AMOUNT ? n : null
}

const owedBy = async (memberId, transaction) =>
  Number(
    await db.accounts_receivable.sum('outstandingAmount', {
      where: { customerId: memberId, creditTerm: TERM, status: { [Op.ne]: STATUS.CANCELLED } },
      transaction
    })
  ) || 0

// An empty limit means the owner set none.
const limitOf = (member) => (member.creditLimit === null ? null : Number(member.creditLimit))
const remainingOf = (limit, owed) => (limit === null ? null : Math.max(0, limit - owed))
const exceeds = (limit, owed, more) => limit !== null && owed + more > limit
const limitError = (status, limit, owed, more) =>
  fail(status, 'CREDIT_LIMIT_EXCEEDED', 'Kas bon melewati limit member. Butuh PIN owner', {
    limit,
    outstanding: owed,
    remaining: remainingOf(limit, owed),
    requested: more
  })

/** BR-CRD-001/003, before the sale is written: may this member owe this much? */
const planSale = async ({ store, customerId, total, terms, user, ownerPin, pinApproved }) => {
  const outlet = await db.location.findByPk(store, { attributes: ['id', 'businessType'] })
  if (outlet?.businessType !== 'retail') {
    throw fail(422, 'STORE_CREDIT_UNAVAILABLE', 'Kas bon hanya ada di outlet Retail')
  }
  const downPayment = wholeRupiah(terms.downPayment ?? 0)
  if (downPayment === null || downPayment >= total) {
    throw fail(422, 'INVALID_DOWN_PAYMENT', 'Uang muka harus lebih kecil dari total belanja')
  }
  if (total > MAX_AMOUNT) throw fail(422, 'INVALID_AMOUNT', 'Total belanja terlalu besar untuk kas bon')
  const dueDate = terms.dueDate || null
  if (dueDate) {
    const real = /^\d{4}-\d{2}-\d{2}$/.test(dueDate) && !Number.isNaN(Date.parse(dueDate)) &&
      new Date(dueDate).toISOString().slice(0, 10) === dueDate
    if (!real || dueDate < getStoreLocalDate(await resolveStoreTimezone(store))) {
      throw fail(422, 'INVALID_DUE_DATE', 'Jatuh tempo tidak boleh sebelum hari ini')
    }
  }
  const member = customerId ? await db.member.findOne({ where: { id: customerId, store, status: 'active' } }) : null
  if (!member) throw fail(422, 'MEMBER_REQUIRED', 'Pilih member yang aktif untuk kas bon')
  if (!member.isCredit) throw fail(422, 'STORE_CREDIT_NOT_ALLOWED', 'Member ini belum diizinkan kas bon')

  const owes = total - downPayment
  const owed = await owedBy(member.id)
  const limit = limitOf(member)
  let overApproved = user?.roleType === 'super_admin'
  let usedPin = false
  if (!overApproved && exceeds(limit, owed, owes)) {
    if (!ownerPin) throw limitError(403, limit, owed, owes)
    if (!pinApproved) await verifyOwnerPin(store, ownerPin)
    overApproved = true
    usedPin = true
  }
  return { store, memberId: member.id, memberName: member.name, downPayment, owes, dueDate, overApproved, usedPin }
}

/** Inside the sale's transaction. The member row serializes two sales racing for one limit. */
const openDebt = async ({ order, plan, userId, transaction }) => {
  const member = await db.member.findByPk(plan.memberId, { transaction, lock: transaction.LOCK.UPDATE })
  if (!member?.isCredit) throw fail(409, 'STORE_CREDIT_NOT_ALLOWED', 'Member ini belum diizinkan kas bon')
  const owed = await owedBy(member.id, transaction)
  const limit = limitOf(member)
  if (!plan.overApproved && exceeds(limit, owed, plan.owes)) throw limitError(409, limit, owed, plan.owes)
  return db.accounts_receivable.create(
    {
      store: plan.store,
      orderId: order.id,
      customerId: member.id,
      customerName: member.name,
      invoiceNo: `KB-${order.orderNumber}`,
      invoiceDate: getStoreLocalDate(await resolveStoreTimezone(plan.store, { transaction })),
      dueDate: plan.dueDate,
      creditTerm: TERM,
      totalAmount: plan.owes,
      paidAmount: 0,
      outstandingAmount: plan.owes,
      status: STATUS.UNPAID,
      createdBy: userId || null
    },
    { transaction }
  )
}

const debtOfOrder = (orderId, transaction) =>
  db.accounts_receivable.findOne({
    where: { orderId, creditTerm: TERM },
    transaction,
    lock: transaction?.LOCK.UPDATE
  })

const statusFor = (outstanding, paid) =>
  outstanding <= 0 ? STATUS.PAID : paid > 0 ? STATUS.PARTIAL : STATUS.UNPAID

/** BR-CRD-004: takes up to `amount` off the debt of a returned sale. Returns what it took. */
const lowerDebtForReturn = async ({ orderId, returnId, amount, userId, transaction }) => {
  const debt = await debtOfOrder(orderId, transaction)
  if (!debt) return 0
  // Money refunded here was never received, so it may not leave the drawer.
  if (debt.status === STATUS.WRITTEN_OFF) {
    throw fail(409, 'STORE_CREDIT_WRITTEN_OFF', 'Kas bon struk ini sudah dihapus sebagai piutang macet, jadi tidak bisa diretur')
  }
  const cut = Math.min(Number(debt.outstandingAmount), amount)
  if (cut <= 0) return 0
  const outstandingAmount = Number(debt.outstandingAmount) - cut
  await debt.update(
    {
      totalAmount: Number(debt.totalAmount) - cut,
      outstandingAmount,
      status: statusFor(outstandingAmount, Number(debt.paidAmount)),
      modifiedBy: userId || null
    },
    { transaction }
  )
  await db.ar_payment.create(
    {
      arId: debt.id,
      amount: cut,
      paymentDate: getStoreLocalDate(await resolveStoreTimezone(debt.store, { transaction })),
      paymentMethod: RETURN,
      reference: `return:${returnId}`,
      createdBy: userId || null
    },
    { transaction }
  )
  return cut
}

/** A voided sale never happened. Money already collected on it has to go back through a return. */
const cancelDebt = async ({ orderId, userId, transaction }) => {
  const debt = await debtOfOrder(orderId, transaction)
  if (!debt) return
  if (Number(debt.paidAmount) > 0 || debt.status === STATUS.WRITTEN_OFF) {
    throw fail(409, 'STORE_CREDIT_HAS_PAYMENTS', 'Kas bon struk ini sudah dicicil atau dihapus, jadi tidak bisa di-void. Pakai retur')
  }
  await debt.update({ outstandingAmount: 0, status: STATUS.CANCELLED, modifiedBy: userId || null }, { transaction })
}

const enqueueJournal = ({ store, payment, amount, kind, method, name, userId, transaction }) =>
  enqueueAccountingJob({
    jobType: 'store_credit_journal',
    store,
    referenceType: 'ar_payment',
    referenceId: payment.id,
    payload: {
      store,
      paymentId: payment.id,
      amount,
      kind,
      method,
      name,
      date: new Date().toISOString(),
      createdBy: userId || null
    },
    transaction
  })

const memberIn = async (store, id, options = {}) => {
  const member = /^\d{1,9}$/.test(String(id)) && (await db.member.findOne({ where: { id: Number(id), store }, ...options }))
  if (!member) throw fail(404, 'MEMBER_NOT_FOUND', 'Member tidak ditemukan')
  return member
}

const parseDetail = (notes) => {
  try {
    return JSON.parse(notes) || {}
  } catch {
    return {}
  }
}

// One payment by the customer can cover several debts: its rows share a key.
const toReceipt = (rows, member) => {
  rows = [...rows].sort((a, b) => a.id - b.id)
  const [first] = rows
  const { reference = null, before = null, after = null, by = null } = parseDetail(first.notes)
  return {
    id: first.id,
    receiptNo: `KBR-${String(first.id).padStart(6, '0')}`,
    paidAt: first.createdAt,
    member: { id: member.id, name: member.name, phoneNumber: member.phoneNumber },
    amount: rows.reduce((s, r) => s + Number(r.amount), 0),
    method: first.paymentMethod,
    reference,
    before,
    after,
    by,
    items: rows.map((r) => ({ orderNumber: r.arData.orderData?.orderNumber || r.arData.invoiceNo, amount: Number(r.amount) }))
  }
}

const withDebt = (memberId) => ({
  model: db.accounts_receivable,
  as: 'arData',
  required: true,
  where: { customerId: memberId, creditTerm: TERM },
  include: [{ model: db.order, as: 'orderData', attributes: ['id', 'orderNumber'] }]
})

/** BR-CRD-002/003: an instalment, oldest debt first. */
const pay = async ({ store, memberId, body, user }) => {
  const amount = wholeRupiah(body.amount)
  if (!amount) throw fail(400, 'INVALID_AMOUNT', 'Isi jumlah yang dibayar')
  const method = normalizePaymentMethod(body.method)
  if (!COLLECT_METHODS.includes(method)) {
    throw fail(422, 'INVALID_PAYMENT_METHOD', 'Pilih tunai, transfer, QRIS, e-wallet, atau kartu')
  }
  const reference = requireTenderReference(method, body.referenceNumber)
  if (reference && reference.length > FIELD_MAX.TEXT) throw fail(400, 'REFERENCE_TOO_LONG', 'Nomor referensi terlalu panjang')
  const key = String(body.idempotencyKey ?? '')
  if (key.length < 8 || key.length > 200) {
    throw fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey (8 to 200 characters) is required')
  }

  return db.sequelize.transaction(async (transaction) => {
    // Serializes two payments (and a double tap) of the same member.
    const member = await memberIn(store, memberId, { transaction, lock: transaction.LOCK.UPDATE })
    const sent = await db.ar_payment.findAll({ where: { reference: key }, include: [withDebt(member.id)], transaction })
    if (sent.length) {
      const receipt = toReceipt(sent, member)
      if (receipt.amount !== amount || receipt.method !== method) {
        throw fail(409, 'IDEMPOTENCY_KEY_REUSED', 'idempotencyKey already used for something else')
      }
      return { receipt, replayed: true, journalJob: null }
    }

    const debts = await db.accounts_receivable.findAll({
      where: { customerId: member.id, store, creditTerm: TERM, outstandingAmount: { [Op.gt]: 0 } },
      order: [['invoiceDate', 'ASC'], ['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE
    })
    const before = debts.reduce((s, d) => s + Number(d.outstandingAmount), 0)
    if (amount > before) {
      throw fail(422, 'MORE_THAN_OWED', 'Jumlahnya lebih besar dari utang member', { outstanding: before })
    }
    const register = method === 'CASH' ? await resolveAttributedRegister(store, transaction) : null
    const paymentDate = getStoreLocalDate(await resolveStoreTimezone(store, { transaction }))
    const by = user?.fullName || user?.userName || null
    const notes = JSON.stringify({ reference, before, after: before - amount, by })
    const rows = []
    let left = amount
    for (const debt of debts) {
      if (left <= 0) break
      const part = Math.min(left, Number(debt.outstandingAmount))
      left -= part
      rows.push(
        await db.ar_payment.create(
          { arId: debt.id, amount: part, paymentDate, paymentMethod: method, reference: key, notes, createdBy: user?.id || null },
          { transaction }
        )
      )
      const paidAmount = Number(debt.paidAmount) + part
      const outstandingAmount = Number(debt.outstandingAmount) - part
      await debt.update(
        { paidAmount, outstandingAmount, status: statusFor(outstandingAmount, paidAmount), modifiedBy: user?.id || null },
        { transaction }
      )
    }
    if (register) {
      // Counted at the close. petty_cash has no journal of its own: the one
      // below books this money (the same split as a consignment payment).
      await db.cashMovement.create(
        {
          store,
          cashRegisterId: register.id,
          type: 'cash_in',
          reasonCode: 'petty_cash',
          amount,
          notes: `Bayar kas bon ${member.name}`,
          status: 'active',
          createdBy: user?.id || null,
          approvedBy: user?.id || null,
          approvedAt: new Date(),
          idempotencyKey: `store-credit:${rows[0].id}`
        },
        { transaction }
      )
    }
    const journalJob = await enqueueJournal({
      store, payment: rows[0], amount, kind: 'payment', method, name: member.name, userId: user?.id, transaction
    })
    const saved = await db.ar_payment.findAll({ where: { reference: key }, include: [withDebt(member.id)], transaction })
    return { receipt: toReceipt(saved, member), replayed: false, journalJob }
  })
}

/** BR-CRD-005 */
const writeOff = async ({ store, id, reason, user }) => {
  const why = String(reason ?? '').trim()
  if (!why) throw fail(422, 'REASON_REQUIRED', 'Isi alasan piutang ini dihapus')
  if (why.length > FIELD_MAX.TEXT) throw fail(400, 'REASON_TOO_LONG', 'Alasan terlalu panjang')
  return db.sequelize.transaction(async (transaction) => {
    const debt = /^\d{1,9}$/.test(String(id)) && (await db.accounts_receivable.findOne({
      where: { id: Number(id), store, creditTerm: TERM },
      transaction,
      lock: transaction.LOCK.UPDATE
    }))
    if (!debt) throw fail(404, 'NOT_FOUND', 'Kas bon tidak ditemukan')
    const amount = Number(debt.outstandingAmount)
    if (amount <= 0) throw fail(409, 'NOTHING_OWED', 'Kas bon ini sudah tidak ada sisanya')
    const payment = await db.ar_payment.create(
      {
        arId: debt.id,
        amount,
        paymentDate: getStoreLocalDate(await resolveStoreTimezone(store, { transaction })),
        paymentMethod: WRITE_OFF,
        reference: 'write-off',
        notes: why,
        createdBy: user?.id || null
      },
      { transaction }
    )
    await debt.update({ outstandingAmount: 0, status: STATUS.WRITTEN_OFF, modifiedBy: user?.id || null }, { transaction })
    const journalJob = await enqueueJournal({
      store, payment, amount, kind: 'write_off', name: debt.customerName, userId: user?.id, transaction
    })
    return { debt, amount, reason: why, journalJob }
  })
}

/** Everyone who may owe or does owe, biggest debt first. */
const listMembers = async (store) => {
  const today = getStoreLocalDate(await resolveStoreTimezone(store))
  const rows = await db.sequelize.query(
    `SELECT m.id, m.name, m."phoneNumber", m."isCredit", m."creditLimit"::float8 AS "limit",
            COALESCE(d.outstanding, 0)::float8 AS outstanding, COALESCE(d.overdue, 0)::float8 AS overdue,
            COALESCE(d.count, 0)::int AS count, d.oldest
       FROM member m
       LEFT JOIN (SELECT "customerId", SUM("outstandingAmount") AS outstanding,
                         SUM("outstandingAmount") FILTER (WHERE "dueDate" < :today) AS overdue,
                         COUNT(*) AS count, MIN("invoiceDate") AS oldest
                    FROM accounts_receivable
                   WHERE store = :store AND "creditTerm" = :term AND "outstandingAmount" > 0 AND "deletedAt" IS NULL
                   GROUP BY "customerId") d ON d."customerId" = m.id
      WHERE m.store = :store AND m."deletedAt" IS NULL AND (m."isCredit" OR d.outstanding > 0)
      ORDER BY outstanding DESC, m.name`,
    { replacements: { store, term: TERM, today }, type: db.sequelize.QueryTypes.SELECT }
  )
  return {
    members: rows.map((r) => ({ ...r, remaining: remainingOf(r.limit, r.outstanding) })),
    outstanding: rows.reduce((s, r) => s + r.outstanding, 0),
    overdue: rows.reduce((s, r) => s + r.overdue, 0)
  }
}

const memberDetail = async ({ store, memberId }) => {
  const member = await memberIn(store, memberId)
  const debts = await db.accounts_receivable.findAll({
    where: { customerId: member.id, store, creditTerm: TERM },
    include: [
      { model: db.order, as: 'orderData', attributes: ['id', 'orderNumber'] },
      { model: db.ar_payment, as: 'payments' }
    ],
    order: [['invoiceDate', 'DESC'], ['id', 'DESC']]
  })
  const payments = new Map()
  for (const debt of debts) {
    for (const p of debt.payments) {
      if ([RETURN, WRITE_OFF].includes(p.paymentMethod)) continue
      p.arData = debt
      payments.set(p.reference, [...(payments.get(p.reference) || []), p])
    }
  }
  const outstanding = debts.reduce((s, d) => s + Number(d.outstandingAmount), 0)
  const limit = limitOf(member)
  return {
    member: { id: member.id, name: member.name, phoneNumber: member.phoneNumber, isCredit: member.isCredit },
    limit,
    outstanding,
    remaining: remainingOf(limit, outstanding),
    debts: debts.map((d) => ({
      id: d.id,
      orderId: d.orderId,
      orderNumber: d.orderData?.orderNumber || d.invoiceNo,
      date: d.invoiceDate,
      dueDate: d.dueDate,
      total: Number(d.totalAmount),
      paid: Number(d.paidAmount),
      outstanding: Number(d.outstandingAmount),
      returned: d.payments.filter((p) => p.paymentMethod === RETURN).reduce((s, p) => s + Number(p.amount), 0),
      writeOffReason: d.payments.find((p) => p.paymentMethod === WRITE_OFF)?.notes || null,
      status: d.status
    })),
    payments: [...payments.values()].map((rows) => toReceipt(rows, member)).sort((a, b) => b.id - a.id)
  }
}

const debtShape = (debt) => ({
  id: debt.id,
  total: Number(debt.totalAmount),
  paid: Number(debt.paidAmount),
  outstanding: Number(debt.outstandingAmount),
  dueDate: debt.dueDate,
  status: debt.status
})

/** The debt of one sale, for its detail page. Null when it was not on credit. */
const orderDebt = async (order) => {
  if (order.paymentMethod !== STORE_CREDIT) return null
  const debt = await debtOfOrder(order.id)
  return debt && debtShape(debt)
}

/**
 * A list of sales, each credit sale with its debt: the sale itself is `paid`
 * from day one, so without this the history calls an unpaid debt settled.
 */
const withDebts = async (orders) => {
  const ids = orders.filter((o) => o.paymentMethod === STORE_CREDIT).map((o) => o.id)
  if (!ids.length) return orders
  const debts = await db.accounts_receivable.findAll({ where: { orderId: ids, creditTerm: TERM } })
  const byOrder = new Map(debts.map((debt) => [Number(debt.orderId), debtShape(debt)]))
  return orders.map((o) =>
    byOrder.has(Number(o.id)) ? { ...(o.toJSON ? o.toJSON() : o), storeCredit: byOrder.get(Number(o.id)) } : o
  )
}

/** Instalments as cash-flow rows ({ typePayment, total }): the sale itself brought no money in. */
const collectedByMethod = ({ stores = [], startDate, endDate }) =>
  db.sequelize.query(
    `SELECT p."paymentMethod" AS "typePayment", SUM(p.amount) AS total
       FROM ar_payment p JOIN accounts_receivable r ON r.id = p."arId"
      WHERE r."creditTerm" = :term AND p."paymentMethod" NOT IN (:noMoney) AND p."deletedAt" IS NULL
        ${stores.length ? 'AND r.store IN (:stores)' : ''}
        ${startDate ? 'AND p."createdAt" >= :startDate' : ''} ${endDate ? 'AND p."createdAt" <= :endDate' : ''}
      GROUP BY p."paymentMethod"`,
    {
      replacements: { term: TERM, noMoney: [RETURN, WRITE_OFF], stores, startDate, endDate },
      type: db.sequelize.QueryTypes.SELECT
    }
  )

module.exports = {
  TERM,
  planSale,
  openDebt,
  owedBy,
  lowerDebtForReturn,
  cancelDebt,
  pay,
  writeOff,
  listMembers,
  memberDetail,
  orderDebt,
  withDebts,
  collectedByMethod
}
