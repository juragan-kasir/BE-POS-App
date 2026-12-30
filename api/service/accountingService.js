'use strict'
const db = require('../../db/models')
const { STORE_CREDIT, reportingBucket } = require('./canonicalPayment')
const { lineHppSql, refundLinesSql } = require('../../utils/refundSql')
const { toStoreDateOnly } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')

const DEFAULT_ACCOUNTS = [
  {
    code: '1000',
    name: 'Cash',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Kas dan setara kas'
  },
  {
    code: '1100',
    name: 'Accounts Receivable',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Piutang usaha'
  },
  {
    code: '1200',
    name: 'Inventory',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Persediaan barang dagang'
  },
  {
    code: '1250',
    name: 'Input Tax (Purchases)',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Pajak masukan atas pembelian'
  },
  {
    code: '1290',
    name: 'Inter-Branch Account',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Barang antar cabang: nol setelah kiriman diterima'
  },
  {
    code: '1300',
    name: 'Fixed Assets',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Aset tetap'
  },
  {
    code: '1390',
    name: 'Accumulated Depreciation',
    type: 'asset',
    normalBalance: 'credit',
    description: 'Penyusutan aset tetap yang sudah dibukukan'
  },
  {
    code: '1400',
    name: 'Bank & E-Wallet',
    type: 'asset',
    normalBalance: 'debit',
    description: 'Kas di bank dan saldo dompet digital'
  },
  {
    code: '2000',
    name: 'Accounts Payable',
    type: 'liability',
    normalBalance: 'credit',
    description: 'Utang usaha'
  },
  {
    code: '2100',
    name: 'Tax Payable',
    type: 'liability',
    normalBalance: 'credit',
    description: 'Utang pajak'
  },
  {
    code: '2200',
    name: 'Salaries Payable',
    type: 'liability',
    normalBalance: 'credit',
    description: 'Hutang gaji & lembur'
  },
  {
    code: '2300',
    name: 'Loans Payable',
    type: 'liability',
    normalBalance: 'credit',
    description: 'Pinjaman yang belum lunas'
  },
  {
    code: '3000',
    name: 'Owner Capital',
    type: 'equity',
    normalBalance: 'credit',
    description: 'Modal pemilik'
  },
  {
    code: '3100',
    name: 'Retained Earnings',
    type: 'equity',
    normalBalance: 'credit',
    description: 'Laba ditahan'
  },
  {
    code: '3200',
    name: 'Owner Drawings',
    type: 'equity',
    normalBalance: 'debit',
    description: 'Prive (uang usaha yang diambil pemilik)'
  },
  {
    code: '4000',
    name: 'Sales Revenue',
    type: 'revenue',
    normalBalance: 'credit',
    description: 'Pendapatan penjualan'
  },
  {
    code: '4100',
    name: 'Service Charge Revenue',
    type: 'revenue',
    normalBalance: 'credit',
    description: 'Pendapatan service charge'
  },
  {
    code: '4900',
    name: 'Other Income',
    type: 'revenue',
    normalBalance: 'credit',
    description: 'Pendapatan lain di luar penjualan'
  },
  {
    code: '5000',
    name: 'Cost of Goods Sold',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Harga pokok penjualan'
  },
  {
    code: '5100',
    name: 'Inventory Waste',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Bahan baku yang dibuang'
  },
  {
    code: '6000',
    name: 'Operating Expenses',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Beban operasional'
  },
  {
    code: '6100',
    name: 'Salaries & Wages',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Beban gaji'
  },
  {
    code: '6200',
    name: 'Bad Debt Expense',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Piutang macet yang dihapus'
  },
  {
    code: '6300',
    name: 'Loan Interest',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Bunga pinjaman'
  },
  {
    code: '6400',
    name: 'Depreciation',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Penyusutan aset tetap'
  },
  {
    code: '6500',
    name: 'Loss on Assets',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Rugi saat aset dijual atau dibuang'
  },
  {
    code: '6900',
    name: 'Cash Over/Short',
    type: 'expense',
    normalBalance: 'debit',
    description: 'Selisih kas laci'
  }
]

const toNumber = (v) => Math.round((Number(v) || 0) * 100) / 100

// PostgreSQL reports this unique constraint as 'account_store_code_unique'
// (and, in some error paths, its 21-char prefix 'account_store_code').
const ACCOUNT_UNIQUE_CONSTRAINTS = ['account_store_code_unique', 'account_store_code']

const isAccountStoreCodeUniqueError = (err) => {
  if (err?.name !== 'SequelizeUniqueConstraintError') return false
  const constraint = err?.parent?.constraint || err?.original?.constraint
  return ACCOUNT_UNIQUE_CONSTRAINTS.includes(constraint)
}

const findAccount = async (store, code) => {
  return db.account.findOne({
    where: { store, code, status: 'active' }
  })
}

const findOrCreateAccount = async (
  store,
  code,
  overrides = {},
  createdBy = null,
  options = {}
) => {
  const transaction = options.transaction || undefined
  const existing = await db.account.findOne({
    where: { store, code },
    transaction
  })
  if (existing) return existing
  const defaults = DEFAULT_ACCOUNTS.find((a) => a.code === code)
  if (!defaults && !overrides.name) return null
  const base = defaults || {}
  try {
    return await db.account.create(
      {
        store,
        code,
        name: overrides.name || base.name,
        type: overrides.type || base.type,
        normalBalance: overrides.normalBalance || base.normalBalance,
        description: overrides.description || base.description || null,
        isSystem: true,
        createdBy
      },
      { transaction }
    )
  } catch (err) {
    // F-08: two postings provisioning the SAME (store, code) can both reach
    // the INSERT before either commits. The unique index
    // account_store_code_unique lets exactly one win; the loser re-reads the
    // winner's row instead of failing the whole posting. Only THIS constraint
    // is retried this way — any other unique violation keeps propagating.
    if (isAccountStoreCodeUniqueError(err)) {
      const winner = await db.account.findOne({ where: { store, code }, transaction })
      if (winner) return winner
      throw err
    }
    throw err
  }
}

async function ensureDefaultAccounts(store, createdBy = null) {
  if (!store) return []
  const existing = await db.account.count({ where: { store } })
  if (existing > 0) return []
  const created = []
  for (const acc of DEFAULT_ACCOUNTS) {
    try {
      created.push(
        await db.account.create({
          store,
          ...acc,
          isSystem: true,
          createdBy
        })
      )
    } catch (err) {
      // F-08: concurrent first postings may both see the count-0 fast path
      // above and both INSERT the same DEFAULT_ACCOUNTS rows. The (store,
      // code) unique index lets exactly one row forward; a losing insert is
      // skipped (the winner created the same row) instead of failing a
      // legitimate posting. Anything OTHER than that specific collision keeps
      // throwing — a real provisioning failure must not be silently hidden.
      if (isAccountStoreCodeUniqueError(err)) {
        continue
      }
      throw err
    }
  }
  return created
}

function makeEntryNumber(store, seq) {
  const pad = String(seq || 1).padStart(6, '0')
  return `JV-${String(store).padStart(4, '0')}-${pad}`
}

// Per-store atomic entryNumber source.
//
// The old implementation read MAX(id)+1 inside a quick SELECT — two concurrent
// postings for the same store both read the same MAX(id) and both issued the
// SAME entryNumber (and, combined with the non-atomic duplicate check, both
// created a full journal for the same business event). The counter lives in
// its own table (journal_entry_sequence, seeded from MAX(id) by the Phase 3
// migration) and is bumped while holding a FOR UPDATE lock on that store's row
// — which ALSO serializes concurrent journal creation for a store, so the
// duplicate check below never races against an in-flight concurrent insert.
async function nextEntrySeq(store, transaction) {
  await db.sequelize.query(
    `INSERT INTO journal_entry_sequence (store, counter, "createdAt", "updatedAt")
     VALUES ($1, 0, NOW(), NOW())
     ON CONFLICT (store) DO NOTHING`,
    { bind: [store], transaction }
  )
  const [rows] = await db.sequelize.query(
    `SELECT counter FROM journal_entry_sequence WHERE store = $1 FOR UPDATE`,
    { bind: [store], transaction }
  )
  const seq = Number(rows[0]?.counter || 0) + 1
  await db.sequelize.query(
    `UPDATE journal_entry_sequence SET counter = $2 WHERE store = $1`,
    { bind: [store, seq], transaction }
  )
  return seq
}

async function existingEntry(store, sourceType, referenceId, transaction) {
  return db.journal_entry.findOne({
    where: { store, sourceType, referenceId: referenceId || null },
    transaction
  })
}

// `date` is a DATEONLY column: the outlet's calendar day, not the server's.
// Handing it a Date books a sale before 07:00 WIB on yesterday (UTC server).
// An unreadable date must fail the posting (the outbox retries and reports it),
// not land quietly on today.
const journalDay = async (store, date, transaction) => {
  if (date && Number.isNaN(new Date(date).getTime())) throw new Error('Invalid journal date')
  return toStoreDateOnly(date, await resolveStoreTimezone(store, { transaction }))
}

// Core double-entry writer: balances lines, dedupes by (sourceType, referenceId)
// and posts atomically. The entry + lines are written inside ONE transaction
// (its own when the caller doesn't supply one). The DB unique index on
// (store, sourceType, referenceId) is the final backstop — if it fires anyway,
// the existing entry is replayed instead of creating a duplicate.
//
// SEMANTIC CHANGE: genuine DB failures now THROW instead of returning null.
// Every posting is dispatched through the accounting outbox, whose attemptJob
// catches the error and leaves the job pending for a bounded retry — silently
// returning null made the caller mark a job 'posted' while no entry existed.
// The null returns below are deliberate no-ops (nothing to post), not errors.
async function createJournalEntry({
  store,
  date,
  description,
  sourceType,
  referenceId,
  lines,
  createdBy,
  transaction
}) {
  if (!store || !lines || lines.length === 0) return null

  const normalized = lines.map((l) => ({
    account: l.account,
    debit: toNumber(l.debit),
    credit: toNumber(l.credit),
    description: l.description || null
  }))

  const invalidLine = normalized.find(
    (l) => l.debit < 0 || l.credit < 0 || (l.debit > 0 && l.credit > 0)
  )
  if (invalidLine) {
    const error = new Error(
      'A journal line must have either a debit or a credit, never both or negative amounts'
    )
    error.code = 'INVALID_JOURNAL_LINE'
    error.status = 400
    throw error
  }

  const clean = normalized.filter((l) => l.debit > 0 || l.credit > 0)
  if (clean.length === 0) return null

  const totalDebit = toNumber(clean.reduce((s, l) => s + l.debit, 0))
  const totalCredit = toNumber(clean.reduce((s, l) => s + l.credit, 0))
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    const error = new Error(
      `Journal entry is unbalanced: debit ${totalDebit} != credit ${totalCredit}`
    )
    error.code = 'UNBALANCED_JOURNAL_ENTRY'
    error.status = 400
    throw error
  }

  await ensureDefaultAccounts(store, createdBy)

  const insertEntry = async (t) => {
    const seq = await nextEntrySeq(store, t)

    // Dedupe runs AFTER acquiring the store's counter lock, so any
    // concurrent posting either joined the queue (it will see our commit
    // below) or already committed the exact same entry (we see it here).
    const dup = await existingEntry(store, sourceType, referenceId, t)
    if (dup) return dup

    let entry
    try {
      entry = await db.journal_entry.create(
        {
          store,
          entryNumber: makeEntryNumber(store, seq),
          date: await journalDay(store, date, t),
          description: description || sourceType,
          sourceType,
          referenceId: referenceId || null,
          totalDebit,
          totalCredit,
          createdBy
        },
        { transaction: t }
      )
    } catch (insertError) {
      // Final DB backstop. Only the own-transaction path can replay safely —
      // the caller-supplied-transaction path exposes the conflict instead.
      if (insertError.name === 'SequelizeUniqueConstraintError' && !transaction) {
        const existing = await existingEntry(store, sourceType, referenceId)
        if (existing) return existing
      }
      throw insertError
    }
    for (const line of clean) {
      await db.journal_entry_line.create(
        { ...line, journalEntry: entry.id, createdBy },
        { transaction: t }
      )
    }
    return entry
  }

  if (transaction) return insertEntry(transaction)
  return db.sequelize.transaction(insertEntry)
}

// Reverse an existing entry by creating a new entry with swapped debit/credit.
async function createReversalEntry({
  store,
  originalEntry,
  description,
  sourceType,
  referenceId,
  date,
  createdBy,
  transaction
}) {
  const lines = await db.journal_entry_line.findAll({
    where: { journalEntry: originalEntry.id },
    transaction
  })
  const reversed = lines.map((l) => ({
    account: l.account,
    debit: toNumber(l.credit),
    credit: toNumber(l.debit),
    description: l.description ? `Reversal: ${l.description}` : null
  }))
  return createJournalEntry({
    store,
    date,
    description:
      description ||
      `Reversal of ${originalEntry.description || originalEntry.sourceType}`,
    sourceType,
    referenceId: referenceId ?? originalEntry.referenceId,
    lines: reversed,
    createdBy,
    transaction
  })
}

// Cancelling an already-completed goods receipt must unwind its purchase
// journal (Dr Inventory / Cr AP) exactly once. The reversal is keyed by the
// same receipt id, so a retried outbox job replays the existing entry rather
// than posting a second one.
async function reversePurchaseJournal({
  store,
  receiptId,
  description,
  date,
  createdBy,
  transaction
}) {
  if (!store || !receiptId) return null
  const original = await db.journal_entry.findOne({
    where: { store, sourceType: 'purchase', referenceId: receiptId },
    transaction
  })
  if (!original) return null
  return createReversalEntry({
    store,
    originalEntry: original,
    sourceType: 'purchase_reversal',
    referenceId: receiptId,
    description: description || `Reversal of goods receipt ${receiptId}`,
    date,
    createdBy,
    transaction
  })
}

// DR-23 §L (BA §35.10): a sale journal debits the account class of its
// tender — CASH → 1000 Cash; CARD, BANK_TRANSFER, E_WALLET, QRIS → 1400
// Bank & E-Wallet. POINTS and OTHER have no decided account ([DEFERRED
// CONFIG]); they, and any unresolvable legacy tender, keep the pre-DR-23
// class 1000 rather than an invented account.
const NON_CASH_CLEARING_METHODS = new Set(['CARD', 'BANK_TRANSFER', 'E_WALLET', 'QRIS'])
const tenderAccountCode = (method) => {
  if (method === STORE_CREDIT) return '1100' // BR-CRD-002: owed, not received
  return NON_CASH_CLEARING_METHODS.has(reportingBucket(method)) ? '1400' : '1000'
}

// The journal is a projection of the ledger: one debit per tender class,
// from the order's settlement rows (mixed tender via splits → one line per
// class). When the settlement rows do not sum exactly to the sale total
// (legacy orders without ledger rows), the order's declared tender carries
// the whole total, as before — only its account class changes.
async function saleDebitsByAccountCode({ orderId, total, paymentMethod }) {
  const rows = orderId
    ? await db.transaction.findAll({
        where: { order: orderId },
        attributes: ['typePayment', 'amount']
      })
    : []
  const byCode = new Map()
  let settled = 0
  for (const row of rows) {
    const amount = toNumber(row.amount)
    if (amount <= 0) continue
    const code = tenderAccountCode(row.typePayment)
    byCode.set(code, toNumber((byCode.get(code) || 0) + amount))
    settled = toNumber(settled + amount)
  }
  if (settled !== total) return new Map([[tenderAccountCode(paymentMethod), total]])
  return byCode
}

async function postOrderJournal({
  store,
  orderId,
  orderNumber,
  subTotal,
  discountAmount,
  taxAmount,
  serviceChargeAmount,
  totalPrice,
  date,
  paymentMethod,
  createdBy
}) {
  const sub = toNumber(subTotal)
  const disc = toNumber(discountAmount)
  const tax = toNumber(taxAmount)
  const sc = toNumber(serviceChargeAmount)
  const total = toNumber(totalPrice)

  const revenueAmount = toNumber(sub - disc)
  if (total <= 0) return null

  const revenueEntry = await findOrCreateAccount(store, '4000')
  if (!revenueEntry) return null

  const lines = []
  const debits = await saleDebitsByAccountCode({ orderId, total, paymentMethod })
  for (const [code, amount] of [...debits].sort(([a], [b]) => a.localeCompare(b))) {
    const debitAcc = await findOrCreateAccount(store, code)
    if (!debitAcc) return null
    lines.push({
      account: debitAcc.id,
      debit: amount,
      credit: 0,
      description: `Payment received for ${orderNumber}`
    })
  }
  if (revenueAmount > 0) {
    lines.push({
      account: revenueEntry.id,
      debit: 0,
      credit: revenueAmount,
      description: `Sales revenue for ${orderNumber}`
    })
  }
  if (tax > 0) {
    const taxAcc = await findOrCreateAccount(store, '2100')
    if (taxAcc)
      lines.push({
        account: taxAcc.id,
        debit: 0,
        credit: tax,
        description: `Tax collected for ${orderNumber}`
      })
  }
  if (sc > 0) {
    const scAcc = await findOrCreateAccount(store, '4100')
    if (scAcc)
      lines.push({
        account: scAcc.id,
        debit: 0,
        credit: sc,
        description: `Service charge for ${orderNumber}`
      })
  }

  const totalDebit = toNumber(lines.reduce((s, l) => s + l.debit, 0))
  const totalCredit = toNumber(lines.reduce((s, l) => s + l.credit, 0))
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    lines.push({
      account: revenueEntry.id,
      debit: 0,
      credit: toNumber(totalDebit - totalCredit),
      description: `Rounding adjustment for ${orderNumber}`
    })
  }

  return createJournalEntry({
    store,
    date,
    description: `Sales ${orderNumber}`,
    sourceType: 'order',
    referenceId: orderId,
    lines,
    createdBy
  })
}

// COGS = Σ (hppSnapshot × quantity), bundles included: the snapshot is the
// unit cost captured at sale time (itemCostService — recipe or purchase
// cost, a bundle's components summed). A line whose cost was unknown
// (hppSnapshot NULL) books no COGS rather than an invented one; the reports
// surface those lines.
// Each line is rounded to the rupiah (lineHppSql), the figure the reports use.
async function computeOrderCogs(orderId) {
  const items = await db.order_item.findAll({
    where: { order: orderId },
    attributes: ['quantity', [db.sequelize.literal(lineHppSql('')), 'lineHpp']]
  })
  let total = 0
  for (const item of items) {
    const qty = Number(item.quantity) || 0
    if (qty <= 0) continue
    total += Number(item.get('lineHpp')) || 0
  }
  return toNumber(total)
}

async function postOrderCogsJournal({
  store,
  orderId,
  orderNumber,
  date,
  createdBy
}) {
  const cogsTotal = await computeOrderCogs(orderId)
  if (cogsTotal <= 0) return null

  const cogsAcc = await findOrCreateAccount(store, '5000')
  const inventoryAcc = await findOrCreateAccount(store, '1200')
  if (!cogsAcc || !inventoryAcc) return null

  return createJournalEntry({
    store,
    date,
    description: `COGS for ${orderNumber}`,
    sourceType: 'cogs',
    referenceId: orderId,
    lines: [
      {
        account: cogsAcc.id,
        debit: cogsTotal,
        credit: 0,
        description: `Cost of goods sold for ${orderNumber}`
      },
      {
        account: inventoryAcc.id,
        debit: 0,
        credit: cogsTotal,
        description: `Inventory consumed for ${orderNumber}`
      }
    ],
    createdBy
  })
}

// Purchase journal at goods receipt: Dr Inventory (+ Input Tax), Cr AP
// (net of PO discount, inclusive of pro-rated PO tax).
async function postPurchaseJournal({
  store,
  receiptId,
  receiptNumber,
  poNumber,
  totalAmount,
  discount,
  taxAmount,
  items,
  date,
  createdBy
}) {
  // A receipt cancelled after completion must not gain a purchase journal
  // from a delayed/retried outbox attempt. Cancellation enqueues the
  // reversal instead (reversePurchaseJournal).
  if (receiptId) {
    const receipt = await db.goodsReceipt.findByPk(receiptId, {
      attributes: ['status']
    })
    if (receipt?.status === 'cancelled') return null
  }

  const gross = items.reduce(
    (s, i) =>
      s + Math.round((Number(i.costPrice) || 0) * (Number(i.qtyReceived) || 0)),
    0
  )
  if (gross <= 0) return null

  let net = gross
  const disc = toNumber(discount)
  const poTotal = toNumber(totalAmount)
  if (disc > 0 && poTotal > 0) {
    net = Math.round(gross - (gross * disc) / poTotal)
  }
  if (net <= 0) return null

  const inventoryAcc = await findOrCreateAccount(store, '1200')
  const apAcc = await findOrCreateAccount(store, '2000')
  if (!inventoryAcc || !apAcc) return null

  // F22-B2-01: PO-level tax was never posted here — AP was credited only
  // for the tax-exclusive `net`, while purchasePayment.js debits AP up to
  // the tax-inclusive po.finalAmount, leaving a permanent residual AP
  // balance for every taxed PO. Pro-rate PO tax across partial receipts
  // using the same gross/poTotal ratio already used for discount, and post
  // it as a separate Input Tax debit (Inventory stays tax-exclusive, so
  // batch/COGS valuation is unaffected) offset by a matching extra AP
  // credit.
  const tax = toNumber(taxAmount)
  let taxPortion = 0
  let taxAcc = null
  if (tax > 0 && poTotal > 0) {
    taxPortion = Math.round((tax * gross) / poTotal)
    if (taxPortion > 0) taxAcc = await findOrCreateAccount(store, '1250')
    if (!taxAcc) taxPortion = 0
  }

  const lines = [
    {
      account: inventoryAcc.id,
      debit: net,
      credit: 0,
      description: `Inventory received ${receiptNumber}`
    }
  ]
  if (taxPortion > 0) {
    lines.push({
      account: taxAcc.id,
      debit: taxPortion,
      credit: 0,
      description: `Purchase tax for ${receiptNumber}`
    })
  }
  lines.push({
    account: apAcc.id,
    debit: 0,
    credit: net + taxPortion,
    description: `Accounts payable for ${receiptNumber}${disc > 0 ? ` (net of PO discount ${disc})` : ''}`
  })

  return createJournalEntry({
    store,
    date,
    description: `Goods receipt ${receiptNumber}${poNumber ? ` (PO: ${poNumber})` : ''}`,
    sourceType: 'purchase',
    referenceId: receiptId,
    lines,
    createdBy
  })
}

// Supplier payment: Dr AP, Cr Cash.
async function postPurchasePaymentJournal({
  store,
  paymentId,
  poNumber,
  amount,
  date,
  createdBy
}) {
  const amt = toNumber(amount)
  if (amt <= 0) return null

  const apAcc = await findOrCreateAccount(store, '2000')
  const cashAcc = await findOrCreateAccount(store, '1000')
  if (!apAcc || !cashAcc) return null

  return createJournalEntry({
    store,
    date,
    description: `Payment for PO ${poNumber || ''}`.trim(),
    sourceType: 'purchase_payment',
    referenceId: paymentId,
    lines: [
      {
        account: apAcc.id,
        debit: amt,
        credit: 0,
        description: `Settle accounts payable ${poNumber || ''}`.trim()
      },
      {
        account: cashAcc.id,
        debit: 0,
        credit: amt,
        description: `Cash paid for PO ${poNumber || ''}`.trim()
      }
    ],
    createdBy
  })
}

// Purchase return reversal: goods go back to supplier → Dr AP, Cr Inventory.
// Batch 32-B (PR-06): reverses the returned base value plus its proportional
// PO-tax share (Dr AP total, Cr Inventory base, Cr Input Tax 1250) — mirroring
// how postPurchaseJournal posts tax separately on the forward path. The
// optional taxAmount defaults to 0, preserving the exact previous lines when
// absent. additionalCost treatment is intentionally untouched (separately
// scoped).
async function postPurchaseReturnJournal({
  store,
  purchaseReturnId,
  returnNumber,
  amount,
  taxAmount = 0,
  date,
  createdBy
}) {
  const amt = toNumber(amount)
  if (amt <= 0) return null

  const apAcc = await findOrCreateAccount(store, '2000')
  const inventoryAcc = await findOrCreateAccount(store, '1200')
  if (!apAcc || !inventoryAcc) return null

  let taxPortion = 0
  let taxAcc = null
  const tax = toNumber(taxAmount)
  if (tax > 0) {
    taxAcc = await findOrCreateAccount(store, '1250')
    if (taxAcc) taxPortion = tax
  }

  const lines = [
    {
      account: apAcc.id,
      debit: amt + taxPortion,
      credit: 0,
      description: `Return credit ${returnNumber}`
    },
    {
      account: inventoryAcc.id,
      debit: 0,
      credit: amt,
      description: `Inventory returned ${returnNumber}`
    }
  ]
  if (taxPortion > 0) {
    lines.push({
      account: taxAcc.id,
      debit: 0,
      credit: taxPortion,
      description: `Purchase tax reversed ${returnNumber}`
    })
  }

  return createJournalEntry({
    store,
    date,
    description: `Purchase return ${returnNumber}`,
    sourceType: 'purchase_return',
    referenceId: purchaseReturnId,
    lines,
    createdBy
  })
}

// Sales return reversal: refund revenue, restore inventory at cost.
async function postSalesReturnJournal({
  store,
  returnId,
  returnNumber,
  orderId,
  refundAmount,
  refundMethod,
  restock = true,
  date,
  createdBy
}) {
  const refund = toNumber(refundAmount)

  // Batch B10: goods not put back into stock keep their cost as a loss — no
  // inventory debit, no COGS reversal.
  // The refund carries its share of tax and service charge, so those come off
  // their own accounts; only the rest reduces sales. Same shares as the
  // reports (utils/refundSql.js).
  const [share] = await db.sequelize.query(
    `SELECT COALESCE(SUM(rl.tax), 0) AS tax, COALESCE(SUM(rl.service), 0) AS service,
            COALESCE(SUM(rl.hpp), 0) AS hpp
       FROM ${refundLinesSql(' AND sr."order" = :orderId')} rl
      WHERE rl."returnId" = :returnId`,
    { replacements: { orderId, returnId }, type: db.sequelize.QueryTypes.SELECT }
  )
  const taxReturned = toNumber(share?.tax)
  const serviceReturned = toNumber(share?.service)
  const cogsReturned = restock ? toNumber(share?.hpp) : 0

  if (refund <= 0 && cogsReturned <= 0) return null

  const lines = []
  if (refund > 0) {
    const revenueAcc = await findOrCreateAccount(store, '4000')
    const isCashRefund = ['cash', 'tunai', 'banknote'].includes(
      String(refundMethod || 'cash').toLowerCase()
    )
    // BR-CRD-004: on a credit sale the refund rows say how much came off the
    // debt and how much was paid out.
    const refundRows = await db.transaction.findAll({ where: { salesReturnId: returnId }, attributes: ['typePayment', 'amount'] })
    const payouts = new Map()
    if (refundRows.some((r) => r.typePayment === STORE_CREDIT)) {
      for (const r of refundRows) {
        const code = tenderAccountCode(r.typePayment)
        payouts.set(code, toNumber((payouts.get(code) || 0) - Number(r.amount)))
      }
    } else {
      payouts.set(isCashRefund ? '1000' : '1400', refund)
    }
    if (!revenueAcc) return null
    for (const [code, amount, what] of [
      ['4000', toNumber(refund - taxReturned - serviceReturned), 'revenue'],
      ['2100', taxReturned, 'tax'],
      ['4100', serviceReturned, 'service charge']
    ]) {
      if (amount <= 0) continue
      const acc = code === '4000' ? revenueAcc : await findOrCreateAccount(store, code)
      if (!acc) return null
      lines.push({
        account: acc.id,
        debit: amount,
        credit: 0,
        description: `Refund ${what} for ${returnNumber}`
      })
    }
    for (const [code, amount] of payouts) {
      const payoutAcc = await findOrCreateAccount(store, code)
      if (!payoutAcc) return null
      const what = { 1000: 'Cash refunded', 1100: 'Debt lowered', 1400: 'Bank & E-Wallet refunded' }[code]
      lines.push({ account: payoutAcc.id, debit: 0, credit: amount, description: `${what} for ${returnNumber}` })
    }
  }
  if (cogsReturned > 0) {
    const inventoryAcc = await findOrCreateAccount(store, '1200')
    const cogsAcc = await findOrCreateAccount(store, '5000')
    if (inventoryAcc && cogsAcc) {
      lines.push(
        {
          account: inventoryAcc.id,
          debit: cogsReturned,
          credit: 0,
          description: `Stock restored for ${returnNumber}`
        },
        {
          account: cogsAcc.id,
          debit: 0,
          credit: cogsReturned,
          description: `COGS reversed for ${returnNumber}`
        }
      )
    }
  }

  return createJournalEntry({
    store,
    date,
    description: `Sales return ${returnNumber}${orderId ? ` (order ${orderId})` : ''}`,
    sourceType: 'sales_return',
    referenceId: returnId,
    lines,
    createdBy
  })
}

// Reverse revenue + COGS journals when an order is cancelled/voided.
async function reverseOrderJournals({
  store,
  orderId,
  orderNumber,
  date,
  createdBy
}) {
  const orderEntry = await db.journal_entry.findOne({
    where: { store, sourceType: 'order', referenceId: orderId }
  })
  if (orderEntry) {
    await createReversalEntry({
      store,
      originalEntry: orderEntry,
      description: `Reversal of cancelled order ${orderNumber}`,
      sourceType: 'order_reversal',
      referenceId: orderId,
      date,
      createdBy
    })
  }

  const cogsEntry = await db.journal_entry.findOne({
    where: { store, sourceType: 'cogs', referenceId: orderId }
  })
  if (cogsEntry) {
    await createReversalEntry({
      store,
      originalEntry: cogsEntry,
      description: `Reversal of cancelled order COGS ${orderNumber}`,
      sourceType: 'cogs_reversal',
      referenceId: orderId,
      date,
      createdBy
    })
  }
}

const payoutAccountCode = (paymentMethod) => {
  const method = String(paymentMethod || 'cash').toLowerCase()
  return method === 'cash' ? '1000' : '1400'
}

const payoutAccountName = (paymentMethod) => {
  const method = String(paymentMethod || 'cash').toLowerCase()
  return method === 'cash' ? 'Cash' : 'Bank & E-Wallet'
}

async function postExpenseJournal({
  store,
  expenseId,
  expenseNumber,
  category,
  categoryAccountCode,
  amount,
  date,
  paymentMethod,
  createdBy,
  transaction
}) {
  const amt = toNumber(amount)
  if (amt <= 0) return null

  const expenseAcc = await findOrCreateAccount(
    store,
    categoryAccountCode || '6000',
    {
      name: category || 'Operating Expenses',
      type: 'expense',
      normalBalance: 'debit'
    },
    createdBy,
    { transaction }
  )
  const payoutAcc = await findOrCreateAccount(
    store,
    payoutAccountCode(paymentMethod),
    {},
    createdBy,
    { transaction }
  )
  if (!expenseAcc || !payoutAcc) return null

  return createJournalEntry({
    store,
    date,
    description: `Expense ${expenseNumber || ''}`.trim(),
    sourceType: 'expense',
    referenceId: expenseId,
    lines: [
      {
        account: expenseAcc.id,
        debit: amt,
        credit: 0,
        description: category
          ? `${category}: ${expenseNumber || ''}`.trim()
          : `Expense ${expenseNumber || ''}`.trim()
      },
      {
        account: payoutAcc.id,
        debit: 0,
        credit: amt,
        description: `${payoutAccountName(paymentMethod)} paid for ${expenseNumber || 'expense'}`
      }
    ],
    createdBy,
    transaction
  })
}

// Rewrites the existing expense journal entry (amount, accounts, date) in place.
// Falls back to posting a new entry when none exists yet.
// The line destruction + recreation is atomic: it runs inside a transaction when
// none is provided by the caller.
async function updateExpenseJournal({
  store,
  expenseId,
  expenseNumber,
  category,
  categoryAccountCode,
  amount,
  date,
  paymentMethod,
  createdBy,
  transaction
}) {
  const amt = toNumber(amount)
  if (amt <= 0) return null

  const existing = await db.journal_entry.findOne({
    where: { store, sourceType: 'expense', referenceId: expenseId },
    transaction
  })
  if (!existing) {
    return postExpenseJournal({
      store,
      expenseId,
      expenseNumber,
      category,
      categoryAccountCode,
      amount,
      date,
      paymentMethod,
      createdBy,
      transaction
    })
  }

  const expenseAcc = await findOrCreateAccount(
    store,
    categoryAccountCode || '6000',
    {
      name: category || 'Operating Expenses',
      type: 'expense',
      normalBalance: 'debit'
    },
    createdBy,
    { transaction }
  )
  const payoutAcc = await findOrCreateAccount(
    store,
    payoutAccountCode(paymentMethod),
    {},
    createdBy,
    { transaction }
  )
  if (!expenseAcc || !payoutAcc) return null

  // F22-B8: two reconciliations for the SAME expense (e.g. an immediate
  // post-commit attempt racing a scheduler drain tick) can each run this
  // function in their own transaction. The lookup above isn't locked, so
  // without a lock here both can destroy+recreate the line rows in an
  // interleaved way — proven by a concurrent-workers test to produce
  // duplicate lines (4 instead of 2). Re-fetching under FOR UPDATE inside
  // the transaction that actually does the rewrite serializes the two:
  // the second rewrite blocks until the first commits, then re-reads the
  // now-current row and cleanly replaces its lines. Same lock idiom
  // already used elsewhere (batchService.js, stockMutationService.js,
  // promoUsageService.js, loyaltyService.js) — not a new locking system.
  const rewrite = async (t) => {
    const locked = await db.journal_entry.findByPk(existing.id, {
      transaction: t,
      lock: t.LOCK.UPDATE
    })
    // Soft-deleted by a concurrent delete-reconciliation while this one
    // was waiting for the lock — leave it deleted, don't resurrect it.
    if (!locked) return existing

    await db.journal_entry_line.destroy({
      where: { journalEntry: locked.id },
      transaction: t
    })
    await db.journal_entry_line.create(
      {
        journalEntry: locked.id,
        account: expenseAcc.id,
        debit: amt,
        credit: 0,
        description: category
          ? `${category}: ${expenseNumber || ''}`.trim()
          : `Expense ${expenseNumber || ''}`.trim(),
        createdBy
      },
      { transaction: t }
    )
    await db.journal_entry_line.create(
      {
        journalEntry: locked.id,
        account: payoutAcc.id,
        debit: 0,
        credit: amt,
        description: `${payoutAccountName(paymentMethod)} paid for ${expenseNumber || 'expense'}`,
        createdBy
      },
      { transaction: t }
    )
    await locked.update(
      {
        date: date ? await journalDay(locked.store, date, t) : locked.date,
        description: `Expense ${expenseNumber || ''}`.trim(),
        totalDebit: amt,
        totalCredit: amt,
        modifiedBy: createdBy
      },
      { transaction: t }
    )
    return locked
  }

  if (transaction) return rewrite(transaction)
  return db.sequelize.transaction(rewrite)
}

// Removes the journal entry (+ lines) tied to an expense so the ledger no
// longer reflects it (used when an approved expense is reverted/edited/deleted).
// The line destruction + entry removal is atomic.
async function deleteExpenseJournal({
  store,
  expenseId,
  createdBy,
  transaction
}) {
  const existing = await db.journal_entry.findOne({
    where: { store, sourceType: 'expense', referenceId: expenseId },
    transaction
  })
  if (!existing) return null

  const remove = async (t) => {
    await db.journal_entry_line.destroy({
      where: { journalEntry: existing.id },
      transaction: t
    })
    await existing.update({ modifiedBy: createdBy }, { transaction: t })
    await existing.destroy({ transaction: t })
    return true
  }

  if (transaction) return remove(transaction)
  return db.sequelize.transaction(remove)
}

// Overtime payroll closing: agregasi approved lembur satu bulan per employee,
// menghasilkan jurnal Dr Beban Gaji (6100) ↔ Cr Hutang Gaji (2200), dan
// mencegah double posting lewat (sourceType, referenceId) periode YYYYMM.
async function postOvertimePayrollJournal({
  store,
  period,
  lines,
  batchId = null,
  date,
  createdBy,
  transaction
}) {
  const total = toNumber(lines.reduce((s, l) => s + toNumber(l.amount), 0))
  if (!store || total <= 0 || lines.length === 0) return null

  const expenseAcc = await findOrCreateAccount(store, '6100')
  const payableAcc = await findOrCreateAccount(store, '2200')
  if (!expenseAcc || !payableAcc) return null

  const clean = lines.filter((l) => toNumber(l.amount) > 0)
  const journalLines = clean.map((l) => ({
    account: expenseAcc.id,
    debit: toNumber(l.amount),
    credit: 0,
    description: `Lembur ${l.employeeName || `#${l.employeeId}`} (${String(l.hours).replace('.', ',')} jam) — ${period}`
  }))
  journalLines.push({
    account: payableAcc.id,
    debit: 0,
    credit: total,
    description: `Hutang lembur periode ${period}`
  })

  // The first posting of a month is keyed by the period (202611). Overtime
  // approved later needs its own key, or createJournalEntry would hand back
  // the first entry and the late hours would never reach the ledger. Negative
  // batch ids cannot meet a period key.
  const periodRef = toNumber(period.replace('-', '')) || null
  const isLate = batchId != null && (await existingEntry(store, 'overtime_payroll', periodRef, transaction))

  return createJournalEntry({
    store,
    date,
    description: `Payroll lembur ${period}${isLate ? ' (susulan)' : ''}`,
    sourceType: 'overtime_payroll',
    referenceId: isLate ? -batchId : periodRef,
    lines: journalLines,
    createdBy,
    transaction
  })
}

// Keeps the ledger consistent with the expense's current state:
// approved + active  -> post (or rewrite) the journal entry
// otherwise          -> remove any existing journal entry
async function syncExpenseJournal({
  store,
  expenseId,
  expenseNumber,
  category,
  categoryAccountCode,
  amount,
  date,
  paymentMethod,
  status,
  isActive = true,
  createdBy,
  transaction
}) {
  if (!store || !expenseId) return null
  if (status === 'approved' && isActive !== false) {
    return updateExpenseJournal({
      store,
      expenseId,
      expenseNumber,
      category,
      categoryAccountCode,
      amount,
      date,
      paymentMethod,
      createdBy,
      transaction
    })
  }
  return deleteExpenseJournal({ store, expenseId, createdBy, transaction })
}

// Outbox handler for jobType 'expense_journal_sync'. Deliberately trusts
// nothing from the caller except `expenseId` — always re-reads the LIVE
// expense row and reconciles the journal to match it. This is what makes
// replaying an old/stale job safe: an event enqueued before a later
// mutation, if processed after that later mutation already landed, just
// re-derives the SAME current truth instead of replaying a stale snapshot,
// so it can never revert or resurrect a journal (Batch 7 expense-outbox
// design — see the repo history for the original design notes).
//
// `paranoid: false` is required here: delete() soft-deletes the expense
// itself, and a soft-deleted row must still converge to "no journal" —
// the default paranoid scope would hide it from findByPk and this would
// silently no-op instead of removing the stale journal.
async function syncExpenseJournalFromState({ expenseId, transaction }) {
  if (!expenseId) return null
  const expense = await db.expense.findByPk(expenseId, {
    include: [{ model: db.expense_category, as: 'categoryData' }],
    paranoid: false,
    transaction
  })
  if (!expense) return null

  const createdBy = expense.modifiedBy || expense.createdBy

  if (expense.deletedAt) {
    return deleteExpenseJournal({
      store: expense.store,
      expenseId: expense.id,
      createdBy,
      transaction
    })
  }

  return syncExpenseJournal({
    store: expense.store,
    expenseId: expense.id,
    expenseNumber: expense.expenseNumber,
    category:
      expense.categoryData?.name || expense.description || null,
    categoryAccountCode: expense.categoryData?.accountCode || null,
    amount: expense.amount,
    date: expense.date,
    paymentMethod: expense.paymentMethod,
    status: expense.status,
    isActive: expense.isActive,
    createdBy,
    transaction
  })
}

// Grinding, gas and wages of a processing run become part of what the pieces
// cost: Dr Inventory, Cr Cash. The materials stay inside Inventory, so they
// need no entry; the sale's COGS journal takes the whole cost out again.
async function postIngredientProcessingJournal({
  store,
  processingId,
  processNo,
  amount,
  date,
  createdBy,
  transaction
}) {
  const total = toNumber(amount)
  if (total <= 0) return null
  const inventoryAcc = await findOrCreateAccount(store, '1200')
  const cashAcc = await findOrCreateAccount(store, '1000')
  if (!inventoryAcc || !cashAcc) return null
  const description = `Biaya olah bahan ${processNo}`
  return createJournalEntry({
    store,
    date,
    description,
    sourceType: 'ingredient_processing',
    referenceId: processingId,
    lines: [
      { account: inventoryAcc.id, debit: total, credit: 0, description },
      { account: cashAcc.id, debit: 0, credit: total, description }
    ],
    createdBy,
    transaction
  })
}

async function reverseIngredientProcessingJournal({ store, processingId, createdBy, transaction }) {
  const originalEntry = await db.journal_entry.findOne({
    where: { store, sourceType: 'ingredient_processing', referenceId: processingId },
    transaction
  })
  // The original may still be waiting in the queue: retry after it.
  if (!originalEntry) throw new Error(`Journal of ingredient processing ${processingId} is not posted yet`)
  return createReversalEntry({
    store,
    originalEntry,
    sourceType: 'ingredient_processing_reversal',
    referenceId: processingId,
    createdBy,
    transaction
  })
}

// Discarded ingredients: the value leaves the inventory and becomes a loss.
// No cash moves. A negative amount is the undo of an earlier waste.
async function postIngredientWasteJournal({ store, historyId, name, amount, date, createdBy, transaction }) {
  const total = toNumber(amount)
  if (total === 0) return null
  const wasteAcc = await findOrCreateAccount(store, '5100')
  const inventoryAcc = await findOrCreateAccount(store, '1200')
  if (!inventoryAcc || !wasteAcc) return null
  const value = Math.abs(total)
  const [debitAcc, creditAcc] = total > 0 ? [wasteAcc, inventoryAcc] : [inventoryAcc, wasteAcc]
  const description = total > 0 ? `Bahan dibuang: ${name}` : `Batal bahan dibuang: ${name}`
  return createJournalEntry({
    store,
    date,
    description,
    sourceType: 'ingredient_waste',
    referenceId: historyId,
    lines: [
      { account: debitAcc.id, debit: value, credit: 0, description },
      { account: creditAcc.id, debit: 0, credit: value, description }
    ],
    createdBy,
    transaction
  })
}

// Settled consignment. The sales took the goods out of Inventory at the
// agreed price, so what the owner of the goods is paid puts that value back:
// Dr Inventory, Cr Cash/Bank. Pieces that were never rung up are paid too and
// become a loss: Dr Inventory Waste, Cr Inventory.
async function postConsignmentJournal({ store, consignmentId, name, paid, lost, method, date, createdBy, transaction }) {
  const inventoryAcc = await findOrCreateAccount(store, '1200')
  const moneyAcc = await findOrCreateAccount(store, method === 'bank' ? '1400' : '1000')
  const wasteAcc = lost > 0 ? await findOrCreateAccount(store, '5100') : null
  if (!inventoryAcc || !moneyAcc || (lost > 0 && !wasteAcc)) return null
  const description = `Bayar titipan ${name}`
  return createJournalEntry({
    store,
    date,
    description,
    sourceType: 'consignment',
    referenceId: consignmentId,
    lines: [
      { account: inventoryAcc.id, debit: paid, credit: 0, description },
      { account: moneyAcc.id, debit: 0, credit: paid, description },
      ...(lost > 0
        ? [
            { account: wasteAcc.id, debit: lost, credit: 0, description: `Titipan hilang: ${name}` },
            { account: inventoryAcc.id, debit: 0, credit: lost, description: `Titipan hilang: ${name}` }
          ]
        : [])
    ],
    createdBy,
    transaction
  })
}

// Goods sent between two outlets of one business. Each outlet keeps its own
// books, so the value leaves the sender's Inventory and enters the receiver's
// through the inter-branch account: across all outlets it nets to zero, and
// what remains there is on the road. No profit, no cash.
//   out: Dr Inter-Branch, Cr Inventory (sender)
//   in: Dr Inventory, Cr Inter-Branch (receiver) — cancel: the same, at the sender
async function postStockTransferJournal({ store, transferId, transferNumber, direction, amount, date, createdBy, transaction }) {
  const total = toNumber(amount)
  if (total <= 0) return null
  const inventoryAcc = await findOrCreateAccount(store, '1200')
  const branchAcc = await findOrCreateAccount(store, '1290')
  if (!inventoryAcc || !branchAcc) return null
  const [debitAcc, creditAcc] = direction === 'out' ? [branchAcc, inventoryAcc] : [inventoryAcc, branchAcc]
  const label = { out: 'Kirim', in: 'Terima', cancel: 'Batal kirim' }[direction]
  const description = `${label} stok antar toko ${transferNumber}`
  return createJournalEntry({
    store,
    date,
    description,
    sourceType: `stock_transfer_${direction}`,
    referenceId: transferId,
    lines: [
      { account: debitAcc.id, debit: total, credit: 0, description },
      { account: creditAcc.id, debit: 0, credit: total, description }
    ],
    createdBy,
    transaction
  })
}

// DR-36: the account on the other side of 1000 Cash for each drawer movement.
// float_topup is "Tambah Modal" in every app. petty_cash and change_fund are
// absent on purpose: that money leaves the drawer but stays the business's own
// cash (1000), and what it is spent on is recorded as an expense.
const CASH_MOVEMENT_ACCOUNTS = {
  float_topup: { cash_in: '3000', cash_out: '3000' },
  owner_draw: { cash_in: '3200', cash_out: '3200' },
  bank_drop: { cash_in: '1400', cash_out: '1400' },
  correction: { cash_in: '6900', cash_out: '6900' },
  other: { cash_in: '4900', cash_out: '6000' }
}

const cashMovementAccountCode = ({ type, reasonCode }) =>
  CASH_MOVEMENT_ACCOUNTS[reasonCode]?.[type] || null

// Journal of one drawer movement. A reversal books the opposite of the
// movement it cancels, on that movement's own account.
async function postCashMovementJournal({ movementId, date, createdBy }) {
  const movement = await db.cashMovement.findByPk(movementId)
  if (!movement) throw new Error(`Cash movement ${movementId} not found`)
  const booked = movement.reversalOfId
    ? await db.cashMovement.findByPk(movement.reversalOfId)
    : movement
  const code = booked && cashMovementAccountCode(booked)
  if (!code) return null

  const { store } = movement
  const cash = await findOrCreateAccount(store, '1000', {}, createdBy)
  const other = await findOrCreateAccount(store, code, {}, createdBy)
  const cashIn = movement.type === 'cash_in'
  const amount = toNumber(movement.amount)
  const description = `Cash movement #${movement.id}${movement.notes ? `: ${movement.notes}` : ''}`
  return createJournalEntry({
    store,
    date: date || movement.createdAt,
    description,
    sourceType: 'cash_movement',
    referenceId: movement.id,
    lines: [
      { account: cash.id, debit: cashIn ? amount : 0, credit: cashIn ? 0 : amount, description },
      { account: other.id, debit: cashIn ? 0 : amount, credit: cashIn ? amount : 0, description }
    ],
    createdBy
  })
}

// BR-FIN-017: the drawer held more or less than it should. Cash follows the
// counted money; the difference is Cash Over/Short, on the day of the close.
async function postCashVarianceJournal({ registerId, createdBy }) {
  const register = await db.cashRegister.findByPk(registerId)
  if (!register) throw new Error(`Cash register ${registerId} not found`)
  const variance = toNumber(register.variance)
  if (variance === 0) return null

  const { store } = register
  const cash = await findOrCreateAccount(store, '1000', {}, createdBy)
  const overShort = await findOrCreateAccount(store, '6900', {}, createdBy)
  const over = Math.max(variance, 0)
  const short = Math.max(-variance, 0)
  const description = `Selisih kas tutup laci #${register.id}`
  return createJournalEntry({
    store,
    date: register.closedAt,
    description,
    sourceType: 'cash_variance',
    referenceId: register.id,
    lines: [
      { account: cash.id, debit: over, credit: short, description },
      { account: overShort.id, debit: short, credit: over, description }
    ],
    createdBy
  })
}

// BR-CRD-002/005: an instalment moves money from Receivables to Cash or Bank;
// a written-off debt becomes an expense.
async function postStoreCreditJournal({ store, paymentId, amount, kind, method, name, date, createdBy }) {
  const paid = kind === 'payment'
  const debit = await findOrCreateAccount(store, paid ? tenderAccountCode(method) : '6200', {}, createdBy)
  const receivable = await findOrCreateAccount(store, '1100', {}, createdBy)
  const description = paid ? `Bayar kas bon ${name}` : `Piutang macet ${name}`
  return createJournalEntry({
    store,
    date,
    description,
    sourceType: paid ? 'store_credit_payment' : 'store_credit_write_off',
    referenceId: paymentId,
    lines: [
      { account: debit.id, debit: toNumber(amount), credit: 0, description },
      { account: receivable.id, debit: 0, credit: toNumber(amount), description }
    ],
    createdBy
  })
}

module.exports = {
  postStoreCreditJournal,
  postCashVarianceJournal,
  cashMovementAccountCode,
  postCashMovementJournal,
  postStockTransferJournal,
  postConsignmentJournal,
  DEFAULT_ACCOUNTS,
  ensureDefaultAccounts,
  findAccount,
  findOrCreateAccount,
  makeEntryNumber,
  nextEntrySeq,
  createJournalEntry,
  postOrderJournal,
  postOrderCogsJournal,
  computeOrderCogs,
  postPurchaseJournal,
  reversePurchaseJournal,
  postPurchasePaymentJournal,
  postPurchaseReturnJournal,
  postSalesReturnJournal,
  reverseOrderJournals,
  postExpenseJournal,
  updateExpenseJournal,
  deleteExpenseJournal,
  syncExpenseJournal,
  syncExpenseJournalFromState,
  postOvertimePayrollJournal,
  postIngredientProcessingJournal,
  reverseIngredientProcessingJournal,
  postIngredientWasteJournal
}
