const db = require('../../db/models')
const { Op } = require('sequelize')
const { createAudit } = require('../../utils/auditLog')
const {
  resolveStoreId,
  requestStoreIds,
  requestStoreWhere,
  callerStoreIds,
  tenantStoreWhere
} = require('../../utils/tenantScope')
const {
  getStoreDayBounds,
  getStoreLocalDate,
  getStorePeriodBounds,
  getStoreTodayBounds,
  toStoreRangeBound
} = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const {
  generateExpenseNumber,
  addInterval
} = require('../../utils/expenseUtil')
const {
  enqueueAccountingJob,
  attemptJob,
  recordImmediateAttempt
} = require('../service/accountingOutboxService')
const {
  DailyWageError,
  salaryCategory,
  listDailyWages,
  payDailyWages,
  listWeeklyWages,
  payWeeklyWages
} = require('../service/dailyWageService')
const {
  normalizeLaundrySettings,
  DEFAULT_APPROVAL_THRESHOLD
} = require('../service/laundryPricing')

const dailyWageFailure = (res, error) => {
  if (error instanceof DailyWageError) {
    return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message })
  }
  console.log(error)
  return res.status(500).json({ success: false, message: 'Internal server error' })
}

// BA-02: cash_movement.idempotencyKey of a drawer-paid expense payment.
// Also read by cashRegister.js (CASH_EXPENSE_RULE_EXCLUSIONS).
const EXPENSE_PAYMENT_KEY = 'expense-payment:'

// BA-02 / E-59: the active drawer cash-outs of an expense's payments. Each is
// marked 'reversed' (the cash is back in that drawer); refused with
// CASH_REGISTER_CLOSED once the shift it came from is closed. Returns how
// many were reversed.
async function reverseDrawerPayments(expense, t) {
  const payments = await db.expense_payment.findAll({
    where: { expenseId: expense.id },
    attributes: ['id'],
    transaction: t
  })
  const keys = payments.map((p) => `${EXPENSE_PAYMENT_KEY}${p.id}`)
  const movements = keys.length
    ? await db.cashMovement.findAll({
        where: { idempotencyKey: keys, status: 'active', type: 'cash_out' },
        transaction: t,
        lock: t.LOCK.UPDATE
      })
    : []
  for (const mv of movements) {
    const register = await db.cashRegister.findByPk(mv.cashRegisterId, {
      transaction: t,
      lock: t.LOCK.UPDATE
    })
    if (!register || register.status !== 'open') {
      const e = new Error('Shift kas tempat pengeluaran ini dibayar sudah ditutup')
      e.statusCode = 409
      e.code = 'CASH_REGISTER_CLOSED'
      throw e
    }
    // 'reversed' drops it from the drawer totals: the cash is back where it
    // was before the payment (no extra correction row — an F2 reversal would
    // add an opposite movement on top).
    await mv.update(
      { status: 'reversed', notes: `${mv.notes || ''} (dibatalkan)`.trim() },
      { transaction: t }
    )
  }
  return movements.length
}

const toStoreId = (value) => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const getStore = (req) => {
  const raw = resolveStoreId(req)
  return toStoreId(raw)
}

// An expense belongs to one outlet. An owner with several must name it: the
// fallback (first outlet) would book the cost on the wrong branch unnoticed.
const outletNotNamed = (req) => (requestStoreIds(req) || []).length > 1
const outletRequired = (res) =>
  res.status(400).json({
    success: false,
    code: 'STORE_REQUIRED',
    message: 'Pilih toko untuk pengeluaran ini'
  })

const IDEMPOTENCY_KEY_MAX = 255

const readIdempotencyKey = (req) => {
  const raw = req.get('Idempotency-Key') || req.body?.idempotencyKey
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

// BA-05: the store approval threshold comes from the laundry outlet settings,
// with the shared default when a laundry outlet has no settings yet. Non-laundry
// outlets keep the pre-BA-05 behaviour (no threshold).
const resolveApprovalThreshold = async (storeId, options = {}) => {
  if (!storeId) return null
  const location = await db.location.findByPk(storeId, {
    attributes: ['id', 'tenantId', 'businessType', 'laundrySettings'],
    include: [
      {
        model: db.tenant,
        as: 'tenant',
        attributes: ['id', 'businessType'],
        required: false
      }
    ],
    transaction: options.transaction
  })
  if (!location) return null
  const isLaundry =
    location.businessType === 'laundry' ||
    location.tenant?.businessType === 'laundry' ||
    location.getDataValue('laundrySettings') != null
  if (!isLaundry) return null
  const settings = normalizeLaundrySettings(location.laundrySettings)
  return settings ? settings.approvalThreshold : DEFAULT_APPROVAL_THRESHOLD
}

const expenseNeedsApproval = (threshold, amount) =>
  threshold != null && Number(amount) >= Number(threshold)

const sameExpensePaymentRequest = (existing, { amount, method, note }) =>
  Number(existing.amount) === Number(amount) &&
  existing.paymentMethod === method &&
  (existing.note || null) === (note || null)

const expenseController = {
  async getAll(req, res) {
    try {
      const store = getStore(req)
      const {
        category,
        status,
        startDate,
        endDate,
        paymentMethod,
        isActive,
        page = 1,
        limit = 10,
        search
      } = req.query

      const where = requestStoreWhere(req)
      const statsWhere = requestStoreWhere(req)

      where.isActive = isActive === 'false' ? false : true
      statsWhere.isActive = true

      const pickedCategory = category || req.query.categoryId
      if (pickedCategory) {
        const picked = await db.expense_category.findByPk(Number(pickedCategory) || 0, {
          attributes: ['id', 'name']
        })
        const twins = picked
          ? await db.expense_category.findAll({
              where: { ...requestStoreWhere(req), name: picked.name },
              attributes: ['id'],
              raw: true
            })
          : []
        where.category = [...new Set([Number(pickedCategory) || 0, ...twins.map((c) => Number(c.id))])]
      }
      if (status) where.status = status
      if (paymentMethod) where.paymentMethod = paymentMethod

      if (search) {
        where[Op.or] = [
          { description: { [Op.iLike]: `%${search}%` } },
          { '$categoryData.name$': { [Op.iLike]: `%${search}%` } }
        ]
      }

      const timezone = await resolveStoreTimezone(store)
      if (startDate || endDate) {
        where.date = {}
        if (startDate) where.date[Op.gte] = toStoreRangeBound(startDate, timezone, 'start')
        if (endDate) where.date[Op.lte] = toStoreRangeBound(endDate, timezone, 'end')
      }

      const offset = (parseInt(page) - 1) * parseInt(limit)

      const [
        rows,
        count,
        draftCount,
        pendingCount,
        approvedCount,
        rejectedCount
      ] = await Promise.all([
        db.expense.findAll({
          where,
          include: [
            {
              model: db.expense_category,
              as: 'categoryData',
              attributes: ['id', 'name', 'icon', 'accountCode']
            },
            {
              model: db.user,
              as: 'creator',
              attributes: ['id', 'fullName']
            },
            {
              model: db.user,
              as: 'employee',
              attributes: ['id', 'fullName']
            },
            {
              model: db.expense,
              as: 'parentExpense',
              attributes: ['id', 'expenseNumber', 'description']
            },
            {
              model: db.location,
              as: 'storeData',
              attributes: ['id', 'name']
            }
          ],
          order: [
            ['date', 'DESC'],
            ['createdAt', 'DESC']
          ],
          limit: parseInt(limit),
          offset
        }),
        // The search reads the category's name, so the count joins it too.
        db.expense.count({
          where,
          include: [{ model: db.expense_category, as: 'categoryData', attributes: [] }]
        }),
        db.expense.count({ where: { ...statsWhere, status: 'draft' } }),
        db.expense.count({ where: { ...statsWhere, status: 'pending' } }),
        db.expense.count({ where: { ...statsWhere, status: 'approved' } }),
        db.expense.count({ where: { ...statsWhere, status: 'rejected' } })
      ])

      const totalAmount = await db.expense.sum('amount', {
        where: { ...statsWhere, status: 'approved' }
      })
      return res.status(200).json({
        success: true,
        message: 'Success get expenses',
        data: rows,
        summary: {
          total: totalAmount || 0,
          count
        },
        stats: {
          draft: draftCount,
          pending: pendingCount,
          approved: approvedCount,
          rejected: rejectedCount
        },
        pagination: {
          total: count,
          page: parseInt(page),
          limit: parseInt(limit),
          totalPages: Math.ceil(count / parseInt(limit))
        }
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async getById(req, res) {
    try {
      const { id } = req.params

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({
        where,
        include: [
          {
            model: db.expense_category,
            as: 'categoryData',
            attributes: ['id', 'name', 'icon', 'accountCode']
          },
          {
            model: db.user,
            as: 'creator',
            attributes: ['id', 'fullName']
          },
          {
            model: db.user,
            as: 'employee',
            attributes: ['id', 'fullName']
          },
          {
            model: db.expense,
            as: 'parentExpense',
            attributes: ['id', 'expenseNumber', 'description']
          },
          {
            model: db.expense_payment,
            as: 'payments',
            attributes: [
              'id',
              'expenseId',
              'store',
              'amount',
              'paymentDate',
              'paymentMethod',
              'note',
              'createdBy',
              'createdAt'
            ],
            include: [
              {
                model: db.user,
                as: 'createdByUser',
                attributes: ['id', 'fullName', 'userName']
              }
            ],
            order: [
              ['paymentDate', 'DESC'],
              ['createdAt', 'DESC']
            ]
          }
        ]
      })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      return res.status(200).json({
        success: true,
        message: 'Success get expense',
        data: expense
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async create(req, res) {
    try {
      const store = getStore(req)
      const {
        categoryId,
        category,
        description,
        amount,
        date,
        paymentMethod,
        notes,
        payee,
        employeeId,
        receipt,
        frequency,
        recurringEndDate,
        status
      } = req.body
      const createdBy = req.user?.id || null
      const resolvedCategory = categoryId || category
      let effectiveStatus = req.user?.roleType === 'kasir' ? 'pending' : status

      if (effectiveStatus !== 'draft' && amount != null && amount !== '') {
        const threshold = await resolveApprovalThreshold(store)
        if (expenseNeedsApproval(threshold, amount)) effectiveStatus = 'pending'
      }

      const isDraft = effectiveStatus === 'draft'
      if (!isDraft && (!resolvedCategory || !amount)) {
        return res.status(400).json({
          success: false,
          message: 'Category and amount are required'
        })
      }
      if (outletNotNamed(req)) return outletRequired(res)

      const expenseNumber = generateExpenseNumber()
      const resolvedDate = date || new Date()
      const resolvedFrequency = frequency === 'once' ? null : frequency || null
      const resolvedStatus = effectiveStatus || 'pending'

      let journalJob = null
      const expense = await db.sequelize.transaction(async (t) => {
        const created = await db.expense.create(
          {
            store: store || null,
            expenseNumber,
            category: resolvedCategory || null,
            description,
            amount: amount ? amount : null,
            date: resolvedDate,
            paymentMethod: paymentMethod || 'cash',
            notes,
            payee: payee || null,
            employeeId: employeeId || null,
            receipt,
            frequency: resolvedFrequency,
            recurringEndDate: recurringEndDate || null,
            nextDueDate: resolvedFrequency
              ? addInterval(new Date(resolvedDate), resolvedFrequency)
              : null,
            status: resolvedStatus,
            createdBy
          },
          { transaction: t }
        )

        // Durable inside the same transaction as the expense row above —
        // a posting failure below is retried, not silently discarded (same
        // pattern as goodsReceipt.js / purchaseReturn.js). The worker
        // re-reads live state, so the enqueue itself carries no accounting
        // snapshot — only the id it needs to reconcile.
        if (resolvedStatus === 'approved') {
          journalJob = await enqueueAccountingJob({
            jobType: 'expense_journal_sync',
            store: created.store,
            referenceType: 'expense',
            referenceId: created.id,
            payload: { expenseId: created.id },
            transaction: t
          })
        }

        return created
      })

      createAudit(
        req,
        'create',
        'expense',
        expense.id,
        `Created expense: ${expense.id}`
      )

      const created = await db.expense.findOne({
        where: { id: expense.id },
        include: [
          {
            model: db.expense_category,
            as: 'categoryData',
            attributes: ['id', 'name', 'accountCode']
          }
        ]
      })

      if (journalJob) {
        const journalResult = await attemptJob(journalJob)
        await recordImmediateAttempt(journalJob, journalResult)
        if (!journalResult.ok) {
          console.error('Expense journal deferred to retry queue:', journalResult.error)
        }
      }

      return res.status(201).json({
        success: true,
        message: 'Success create expense',
        data: created
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async bulkCreate(req, res) {
    const store = getStore(req)
    const items = req.body.items || []
    const createdBy = req.user?.id || null

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Expense items are required'
      })
    }

    // Each row names its own outlet; without one it takes the request's.
    const itemStore = (item) => toStoreId(item.store) ?? (outletNotNamed(req) ? null : store)
    const roster = await callerStoreIds(req)
    for (const item of items) {
      const target = itemStore(item)
      if (target == null && roster !== null) return outletRequired(res)
      if (target != null && roster !== null && !roster.includes(target)) {
        return res.status(403).json({
          success: false,
          code: 'FOREIGN_STORE',
          message: 'Anda hanya dapat mengakses data di toko Anda'
        })
      }
    }

    let transaction
    let committed = false
    const journalJobs = []
    try {
      transaction = await db.sequelize.transaction()

      const created = []
      for (const item of items) {
        const resolvedCategory = item.categoryId || item.category
        const isDraft = item.status === 'draft'
        if (!isDraft && (!resolvedCategory || !item.amount)) {
          throw new Error('Category and amount are required')
        }

        const resolvedDate = item.date || new Date()
        const resolvedFrequency =
          item.frequency === 'once' ? null : item.frequency || null
        const resolvedStatus = item.status || 'pending'

        const expense = await db.expense.create(
          {
            store: itemStore(item),
            expenseNumber: generateExpenseNumber(),
            category: resolvedCategory || null,
            description: item.description,
            amount: item.amount ? item.amount : null,
            date: resolvedDate,
            paymentMethod: item.paymentMethod || 'cash',
            notes: item.notes,
            payee: item.payee || null,
            employeeId: item.employeeId || null,
            receipt: item.receipt,
            frequency: resolvedFrequency,
            recurringEndDate: item.recurringEndDate || null,
            nextDueDate: resolvedFrequency
              ? addInterval(new Date(resolvedDate), resolvedFrequency)
              : null,
            status: resolvedStatus,
            createdBy
          },
          { transaction }
        )
        created.push(expense)

        if (resolvedStatus === 'approved') {
          const job = await enqueueAccountingJob({
            jobType: 'expense_journal_sync',
            store: expense.store,
            referenceType: 'expense',
            referenceId: expense.id,
            payload: { expenseId: expense.id },
            transaction
          })
          journalJobs.push(job)
        }
      }

      await transaction.commit()
      committed = true

      createAudit(
        req,
        'create',
        'expense',
        null,
        `Bulk created ${created.length} expenses`
      )

      const records = await db.expense.findAll({
        where: { id: created.map((e) => e.id) },
        include: [
          {
            model: db.expense_category,
            as: 'categoryData',
            attributes: ['id', 'name', 'accountCode']
          }
        ],
        order: [['id', 'ASC']]
      })

      for (const job of journalJobs) {
        const journalResult = await attemptJob(job)
        await recordImmediateAttempt(job, journalResult)
        if (!journalResult.ok) {
          console.error('Expense journal deferred to retry queue:', journalResult.error)
        }
      }

      return res.status(201).json({
        success: true,
        message: `Success create ${records.length} expenses`,
        data: records,
        count: records.length
      })
    } catch (error) {
      if (transaction && !committed) {
        try {
          await transaction.rollback()
        } catch (rollbackError) {
          console.error('Bulk create rollback failed:', rollbackError.message)
        }
      }
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async update(req, res) {
    try {
      const { id } = req.params
      const {
        categoryId,
        category,
        description,
        amount,
        date,
        paymentMethod,
        status,
        notes,
        payee,
        employeeId,
        receipt,
        frequency,
        recurringEndDate
      } = req.body
      const modifiedBy = req.user?.id || null

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      const categoryProvided =
        categoryId !== undefined
          ? categoryId
          : category !== undefined
            ? category
            : undefined
      const resolvedCategoryId =
        categoryProvided !== undefined
          ? categoryProvided || null
          : expense.category

      const resolvedFrequency =
        frequency !== undefined
          ? frequency === 'once'
            ? null
            : frequency || null
          : expense.frequency || null

      let nextDueDate = expense.nextDueDate
      if (frequency !== undefined && frequency !== 'once') {
        nextDueDate = addInterval(new Date(date || expense.date), frequency)
      } else if (frequency === 'once') {
        nextDueDate = null
      } else if (date && resolvedFrequency) {
        nextDueDate = addInterval(new Date(date), resolvedFrequency)
      }

      let journalJob = null
      await db.sequelize.transaction(async (t) => {
        await expense.update(
          {
            category: resolvedCategoryId,
            description:
              description !== undefined ? description : expense.description,
            amount:
              amount !== undefined
                ? amount || amount === 0
                  ? amount
                  : null
                : expense.amount,
            date: date || expense.date,
            paymentMethod: paymentMethod || expense.paymentMethod,
            status: status || expense.status,
            notes: notes !== undefined ? notes : expense.notes,
            payee: payee !== undefined ? payee || null : expense.payee,
            employeeId:
              employeeId !== undefined ? employeeId || null : expense.employeeId,
            receipt: receipt !== undefined ? receipt : expense.receipt,
            frequency: resolvedFrequency,
            recurringEndDate:
              recurringEndDate !== undefined
                ? recurringEndDate || null
                : expense.recurringEndDate || null,
            nextDueDate,
            modifiedBy
          },
          { transaction: t }
        )

        // Durable inside the same transaction as the update above. The
        // worker re-reads live state — no accounting fields need to be
        // resolved here (the old direct categoryRow lookup is no longer
        // needed in the controller at all).
        journalJob = await enqueueAccountingJob({
          jobType: 'expense_journal_sync',
          store: expense.store,
          referenceType: 'expense',
          referenceId: expense.id,
          payload: { expenseId: expense.id },
          transaction: t
        })
      })

      const journalResult = await attemptJob(journalJob)
      await recordImmediateAttempt(journalJob, journalResult)
      if (!journalResult.ok) {
        console.error('Expense journal deferred to retry queue:', journalResult.error)
      }

      createAudit(req, 'update', 'expense', id, `Updated expense: ${id}`)

      return res.status(200).json({
        success: true,
        message: 'Success update expense',
        data: expense
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async approve(req, res) {
    try {
      const { id } = req.params

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      if (expense.status !== 'pending') {
        return res.status(400).json({
          success: false,
          message: 'Only pending expenses can be approved'
        })
      }

      let journalJob = null
      await db.sequelize.transaction(async (t) => {
        await expense.update({ status: 'approved' }, { transaction: t })

        journalJob = await enqueueAccountingJob({
          jobType: 'expense_journal_sync',
          store: expense.store,
          referenceType: 'expense',
          referenceId: expense.id,
          payload: { expenseId: expense.id },
          transaction: t
        })
      })

      const journalResult = await attemptJob(journalJob)
      await recordImmediateAttempt(journalJob, journalResult)
      if (!journalResult.ok) {
        console.error('Expense journal deferred to retry queue:', journalResult.error)
      }

      createAudit(req, 'approve', 'expense', id, `Approved expense: ${id}`)

      return res.status(200).json({
        success: true,
        message: 'Success approve expense'
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async reject(req, res) {
    try {
      const { id } = req.params

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      if (expense.status !== 'pending') {
        return res.status(400).json({
          success: false,
          message: 'Only pending expenses can be rejected'
        })
      }

      let journalJob = null
      await db.sequelize.transaction(async (t) => {
        await expense.update({ status: 'rejected' }, { transaction: t })

        // Reconciliation (not a direct deleteExpenseJournal call): the
        // worker re-reads live status and routes to the delete branch
        // itself, through the same expense_journal_sync path every other
        // mutation uses — one job type, no operation-specific variants.
        journalJob = await enqueueAccountingJob({
          jobType: 'expense_journal_sync',
          store: expense.store,
          referenceType: 'expense',
          referenceId: expense.id,
          payload: { expenseId: expense.id },
          transaction: t
        })
      })

      const journalResult = await attemptJob(journalJob)
      await recordImmediateAttempt(journalJob, journalResult)
      if (!journalResult.ok) {
        console.error('Expense journal deferred to retry queue:', journalResult.error)
      }

      createAudit(req, 'reject', 'expense', id, `Rejected expense: ${id}`)

      return res.status(200).json({
        success: true,
        message: 'Success reject expense'
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async markPaid(req, res) {
    try {
      const { id } = req.params
      const { paymentDate, paymentMethod, note } = req.body
      const createdBy = req.user?.id || null
      const idempotencyKey = readIdempotencyKey(req)
      if (idempotencyKey && idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_IDEMPOTENCY_KEY',
          message: `Idempotency key is too long (max ${IDEMPOTENCY_KEY_MAX})`
        })
      }

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      if (expense.status === 'rejected') {
        return res.status(400).json({
          success: false,
          message: 'Rejected expenses cannot be marked as paid'
        })
      }

      const method = paymentMethod || expense.paymentMethod || 'cash'
      // BA-02 (BR-LDY-024): paid in cash out of an open drawer → the money
      // leaves that register now. Recorded as a petty_cash movement in the
      // same transaction, so "kas seharusnya" drops by the amount.
      const cashRegisterId = req.body?.cashRegisterId != null ? Number(req.body.cashRegisterId) : null
      if (cashRegisterId != null && method !== 'cash') {
        return res.status(422).json({
          success: false,
          code: 'CASH_REGISTER_ONLY_FOR_CASH',
          message: 'cashRegisterId only applies to a cash payment'
        })
      }

      let isPaid = true
      let nextDueDate = expense.nextDueDate
      let replayed = false

      try {
        await db.sequelize.transaction(async (t) => {
          // Serialize concurrent pays (double click / retried request): the
          // expense row lock makes the idempotency lookup and payment insert
          // atomic for one expense.
          const locked = await db.expense.findByPk(expense.id, { transaction: t, lock: t.LOCK.UPDATE })
          if (!locked) {
            const e = new Error('Expense not found')
            e.statusCode = 404
            throw e
          }

          if (idempotencyKey) {
            const existing = await db.expense_payment.findOne({
              where: { expenseId: locked.id, idempotencyKey },
              transaction: t
            })
            if (existing) {
              if (
                !sameExpensePaymentRequest(existing, {
                  amount: locked.amount || 0,
                  method,
                  note
                })
              ) {
                const e = new Error('Idempotency key already used with a different payload')
                e.statusCode = 409
                e.code = 'IDEMPOTENCY_MISMATCH'
                throw e
              }
              isPaid = Boolean(locked.isPaid)
              nextDueDate = locked.nextDueDate
              replayed = true
              return
            }
          }

          if (locked.status === 'rejected') {
            const e = new Error('Rejected expenses cannot be marked as paid')
            e.statusCode = 400
            throw e
          }

          // BA-05: an expense at or above the store threshold needs an admin
          // approval before it can be paid. Below-threshold pending expenses
          // keep the pre-BA-05 pay path.
          const threshold = await resolveApprovalThreshold(locked.store, { transaction: t })
          if (expenseNeedsApproval(threshold, locked.amount) && locked.status !== 'approved') {
            const e = new Error('Expense must be approved before it can be marked as paid')
            e.statusCode = 409
            e.code = 'EXPENSE_NOT_APPROVED'
            throw e
          }

          if (locked.isPaid && !locked.frequency) {
            const e = new Error('Pengeluaran ini sudah dibayar')
            e.statusCode = 409
            e.code = 'EXPENSE_ALREADY_PAID'
            throw e
          }

          isPaid = true
          nextDueDate = locked.nextDueDate
          if (locked.frequency) {
            const next = addInterval(
              new Date(locked.nextDueDate || locked.date || new Date()),
              locked.frequency
            )
            if (
              locked.recurringEndDate &&
              new Date(next) > new Date(locked.recurringEndDate)
            ) {
              nextDueDate = null
            } else {
              nextDueDate = next
              isPaid = false
            }
          }

          const payment = await db.expense_payment.create(
            {
              expenseId: locked.id,
              store: locked.store,
              amount: locked.amount || 0,
              paymentDate: paymentDate || new Date(),
              paymentMethod: method,
              note: note || null,
              createdBy,
              idempotencyKey
            },
            { transaction: t }
          )
          await locked.update(
            { isPaid, nextDueDate, paidAt: isPaid ? new Date() : null, modifiedBy: createdBy },
            { transaction: t }
          )
          if (cashRegisterId == null) return
          const register = await db.cashRegister.findOne({
            where: { id: cashRegisterId, store: locked.store },
            transaction: t,
            lock: t.LOCK.UPDATE
          })
          if (!register || register.status !== 'open') {
            const e = new Error('Shift kas belum dibuka atau sudah ditutup')
            e.statusCode = 409
            e.code = 'CASH_REGISTER_CLOSED'
            throw e
          }
          await db.cashMovement.create(
            {
              store: register.store,
              cashRegisterId: register.id,
              type: 'cash_out',
              reasonCode: 'petty_cash',
              amount: Math.round(Number(locked.amount) || 0),
              notes: `Pengeluaran ${locked.expenseNumber || '#' + locked.id}: ${locked.description || ''}`.trim(),
              status: 'active',
              createdBy,
              approvedBy: createdBy,
              approvedAt: new Date(),
              idempotencyKey: `${EXPENSE_PAYMENT_KEY}${payment.id}`
            },
            { transaction: t }
          )
        })
      } catch (err) {
        if (err.name === 'SequelizeUniqueConstraintError' && idempotencyKey) {
          const existing = await db.expense_payment.findOne({
            where: { expenseId: expense.id, idempotencyKey }
          })
          if (existing) {
            if (
              !sameExpensePaymentRequest(existing, {
                amount: expense.amount || 0,
                method,
                note
              })
            ) {
              return res.status(409).json({
                success: false,
                code: 'IDEMPOTENCY_MISMATCH',
                message: 'Idempotency key already used with a different payload'
              })
            }
            const fresh = await db.expense.findByPk(expense.id)
            return res.status(200).json({
              success: true,
              message: 'Success mark expense as paid',
              data: {
                id: fresh.id,
                isPaid: fresh.isPaid,
                nextDueDate: fresh.nextDueDate
              }
            })
          }
        }
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message })
        }
        throw err
      }

      if (!replayed) {
        createAudit(req, 'update', 'expense', id, `Marked expense as paid: ${id}`)
      }

      return res.status(200).json({
        success: true,
        message: 'Success mark expense as paid',
        data: { id: expense.id, isPaid, nextDueDate }
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async markUnpaid(req, res) {
    try {
      const { id } = req.params
      const createdBy = req.user?.id || null

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      // BA-02 (BR-LDY-024 "+ void pengeluaran tunai"): money paid out of a
      // drawer goes back into that drawer. Refused once that shift is closed.
      try {
        await db.sequelize.transaction(async (t) => {
          await reverseDrawerPayments(expense, t)
          await expense.update(
            { isPaid: false, paidAt: null, modifiedBy: createdBy },
            { transaction: t }
          )
        })
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message })
        }
        throw err
      }

      createAudit(
        req,
        'update',
        'expense',
        id,
        `Marked expense as unpaid: ${id}`
      )

      return res.status(200).json({
        success: true,
        message: 'Success mark expense as unpaid',
        data: { id: expense.id, isPaid: false }
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async getUpcomingPayments(req, res) {
    try {
      const storeIds = requestStoreIds(req)
      const days = parseInt(req.query.days, 10) || 7

      const now = new Date()
      const horizon = new Date(now.getTime() + days * 86400000)

      const where = {
        status: 'approved',
        isPaid: false,
        isActive: true,
        frequency: { [Op.not]: null },
        nextDueDate: { [Op.gte]: now, [Op.lte]: horizon },
        ...requestStoreWhere(req)
      }

      const rows = await db.expense.findAll({
        where,
        include: [
          {
            model: db.expense_category,
            as: 'categoryData',
            attributes: ['id', 'name']
          },
          {
            model: db.user,
            as: 'employee',
            attributes: ['id', 'fullName']
          }
        ],
        order: [['nextDueDate', 'ASC']],
        limit: 20
      })

      let storeNameMap = {}
      try {
        const locations = await db.location.findAll({
          attributes: ['id', 'name'],
          where: storeIds ? { id: storeIds } : undefined
        })
        storeNameMap = Object.fromEntries(locations.map((l) => [l.id, l.name]))
      } catch {
        storeNameMap = {}
      }

      const data = rows.map((r) => ({
        id: r.id,
        expenseNumber: r.expenseNumber,
        description: r.description,
        amount: r.amount,
        date: r.date,
        nextDueDate: r.nextDueDate,
        frequency: r.frequency,
        paymentMethod: r.paymentMethod,
        payee: r.payee,
        store: r.store,
        storeName: storeNameMap[r.store] || null,
        categoryName: r.categoryData?.name || null,
        employeeName: r.employee?.fullName || null
      }))

      return res.status(200).json({
        success: true,
        message: 'Success get upcoming payments',
        data,
        count: data.length
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async setActive(req, res) {
    try {
      const { id } = req.params
      const { isActive } = req.body

      if (typeof isActive !== 'boolean') {
        return res.status(400).json({
          success: false,
          message: 'isActive must be a boolean'
        })
      }

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      let journalJob = null
      try {
        await db.sequelize.transaction(async (t) => {
          // E-59: voiding an expense that was paid from a drawer puts the
          // cash back in that drawer (same rule as mark-unpaid); a void must
          // never leave the shift short of money it still holds.
          const locked = await db.expense.findByPk(expense.id, { transaction: t, lock: t.LOCK.UPDATE })
          const reversed = !isActive && locked.isPaid
            ? await reverseDrawerPayments(locked, t)
            : 0
          await locked.update(
            {
              isActive,
              ...(reversed ? { isPaid: false, paidAt: null } : {}),
              modifiedBy: req.user?.id || null
            },
            { transaction: t }
          )

          journalJob = await enqueueAccountingJob({
            jobType: 'expense_journal_sync',
            store: expense.store,
            referenceType: 'expense',
            referenceId: expense.id,
            payload: { expenseId: expense.id },
            transaction: t
          })
        })
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message })
        }
        throw err
      }

      const journalResult = await attemptJob(journalJob)
      await recordImmediateAttempt(journalJob, journalResult)
      if (!journalResult.ok) {
        console.error('Expense journal deferred to retry queue:', journalResult.error)
      }

      createAudit(
        req,
        'update',
        'expense',
        id,
        `${isActive ? 'Activated' : 'Archived'} expense: ${id}`
      )

      return res.status(200).json({
        success: true,
        message: isActive
          ? 'Success activate expense'
          : 'Success archive expense',
        data: { id: expense.id, isActive }
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async delete(req, res) {
    try {
      const { id } = req.params

      const where = await tenantStoreWhere(req, { id })

      const expense = await db.expense.findOne({ where })

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: 'Expense not found'
        })
      }

      let journalJob = null
      await db.sequelize.transaction(async (t) => {
        await expense.destroy({ transaction: t })

        // The worker loads with paranoid:false so it can see this
        // soft-deleted row and correctly route to journal removal — see
        // syncExpenseJournalFromState's deletedAt check.
        journalJob = await enqueueAccountingJob({
          jobType: 'expense_journal_sync',
          store: expense.store,
          referenceType: 'expense',
          referenceId: expense.id,
          payload: { expenseId: expense.id },
          transaction: t
        })
      })

      const journalResult = await attemptJob(journalJob)
      await recordImmediateAttempt(journalJob, journalResult)
      if (!journalResult.ok) {
        console.error('Expense journal deferred to retry queue:', journalResult.error)
      }

      createAudit(req, 'delete', 'expense', id, `Deleted expense: ${id}`)

      return res.status(200).json({
        success: true,
        message: 'Success delete expense'
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  async getSummary(req, res) {
    try {
      const store = getStore(req)
      const { startDate, endDate } = req.query

      const where = { ...requestStoreWhere(req), status: 'approved', isActive: true }

      const timezone = await resolveStoreTimezone(store)
      if (startDate || endDate) {
        where.date = {}
        if (startDate) where.date[Op.gte] = toStoreRangeBound(startDate, timezone, 'start')
        if (endDate) where.date[Op.lte] = toStoreRangeBound(endDate, timezone, 'end')
      }

      const totalAmount = await db.expense.sum('amount', { where })

      const byCategory = await db.expense.findAll({
        where,
        attributes: [
          'category',
          [db.sequelize.fn('SUM', db.sequelize.col('amount')), 'total']
        ],
        include: [
          {
            model: db.expense_category,
            as: 'categoryData',
            attributes: ['id', 'name', 'icon']
          }
        ],
        group: [
          'category',
          'categoryData.id',
          'categoryData.name',
          'categoryData.icon'
        ],
        raw: false
      })

      const byPaymentMethod = await db.expense.findAll({
        where,
        attributes: [
          'paymentMethod',
          [db.sequelize.fn('SUM', db.sequelize.col('amount')), 'total']
        ],
        group: ['paymentMethod'],
        raw: false
      })

      const now = new Date()
      const today = getStoreTodayBounds(timezone, now)
      const week = getStorePeriodBounds('week', timezone, now)
      const month = getStorePeriodBounds('month', timezone, now)
      const year = getStoreLocalDate(timezone, now).slice(0, 4)

      const periodWhere = { ...requestStoreWhere(req), status: 'approved', isActive: true }
      const sumPeriod = async (from, to) => {
        const row = await db.expense.sum('amount', {
          where: { ...periodWhere, date: { [Op.gte]: from, [Op.lte]: to } }
        })
        return row || 0
      }

      const [daily, weekly, monthly, yearly] = await Promise.all([
        sumPeriod(today.start, today.end),
        sumPeriod(week.start, week.end),
        sumPeriod(month.start, month.end),
        sumPeriod(
          getStoreDayBounds(`${year}-01-01`, timezone).start,
          getStoreDayBounds(`${year}-12-31`, timezone).end
        )
      ])

      return res.status(200).json({
        success: true,
        message: 'Success get expense summary',
        data: {
          total: totalAmount || 0,
          byCategory,
          byPaymentMethod,
          periods: {
            daily,
            weekly,
            monthly,
            yearly
          }
        }
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  },

  // Daily-paid employees of the outlet on one day: who clocked in, who is
  // already paid.
  async dailyWages(req, res) {
    try {
      const store = getStore(req)
      if (outletNotNamed(req)) return outletRequired(res)
      if (!store) return res.status(400).json({ success: false, message: 'Store is required' })
      const data = await listDailyWages({ store: Number(store), date: req.query.date || null })
      return res.status(200).json({ success: true, data })
    } catch (error) {
      return dailyWageFailure(res, error)
    }
  },

  // The same people over the seven days up to payday.
  async weeklyWages(req, res) {
    try {
      const store = getStore(req)
      if (outletNotNamed(req)) return outletRequired(res)
      if (!store) return res.status(400).json({ success: false, message: 'Store is required' })
      const data = await listWeeklyWages({ store: Number(store), date: req.query.date || null })
      return res.status(200).json({ success: true, data })
    } catch (error) {
      return dailyWageFailure(res, error)
    }
  },

  async payWeeklyWages(req, res) {
    try {
      const store = getStore(req)
      if (outletNotNamed(req)) return outletRequired(res)
      if (!store) return res.status(400).json({ success: false, message: 'Store is required' })
      const { date, items, paymentMethod } = req.body
      const { jobs, ...data } = await payWeeklyWages({
        store: Number(store),
        date,
        items,
        paymentMethod,
        userId: req.user?.id || null
      })
      for (const job of jobs) {
        const result = await attemptJob(job)
        await recordImmediateAttempt(job, result)
        if (!result.ok) console.error('Wage journal deferred to retry queue:', result.error)
      }
      createAudit(req, 'create', 'expense', null, `Weekly wages ${data.from} to ${data.to} (${data.created} days)`)
      return res.status(201).json({ success: true, data })
    } catch (error) {
      return dailyWageFailure(res, error)
    }
  },

  async payDailyWages(req, res) {
    try {
      const store = getStore(req)
      if (outletNotNamed(req)) return outletRequired(res)
      if (!store) return res.status(400).json({ success: false, message: 'Store is required' })
      const { date, items, paymentMethod } = req.body
      const { jobs, ...data } = await payDailyWages({
        store: Number(store),
        date,
        items,
        paymentMethod,
        userId: req.user?.id || null
      })
      for (const job of jobs) {
        const result = await attemptJob(job)
        await recordImmediateAttempt(job, result)
        if (!result.ok) console.error('Wage journal deferred to retry queue:', result.error)
      }
      createAudit(
        req,
        'create',
        'expense',
        null,
        `Daily wages ${data.date} (${data.created} created, ${data.skipped} skipped)`
      )
      return res.status(data.created > 0 ? 201 : 200).json({ success: true, data })
    } catch (error) {
      return dailyWageFailure(res, error)
    }
  },

  async generateSalary(req, res) {
    try {
      const store = getStore(req)
      const { month, employeeIds, paymentMethod } = req.body
      const resolvedStore =
        Number(store || req.body.storeId || req.body.store) || null

      if (outletNotNamed(req)) return outletRequired(res)
      if (!resolvedStore) {
        return res.status(400).json({
          success: false,
          message: 'Store is required'
        })
      }

      const now = new Date()
      let year = now.getFullYear()
      let monthIndex = now.getMonth()
      if (month && /^\d{4}-\d{2}$/.test(month)) {
        const parts = month.split('-')
        year = parseInt(parts[0], 10)
        monthIndex = parseInt(parts[1], 10) - 1
      }
      const start = new Date(year, monthIndex, 1)
      const end = new Date(year, monthIndex + 1, 1, 0, 0, -1)
      const monthLabel = `${String(monthIndex + 1).padStart(2, '0')}/${year}`

      let created = 0
      let skipped = 0
      let categoryId = null
      const journalJobs = []

      await db.sequelize.transaction(async (transaction) => {
        const category = await salaryCategory(resolvedStore, req.user?.id, transaction)
        categoryId = category.id

        const empWhere = {
          userType: 'user',
          status: 'active',
          monthlySalary: { [Op.gt]: 0 },
          store: resolvedStore
        }
        if (employeeIds && employeeIds.length > 0) {
          empWhere.id = employeeIds
        }
        const employees = await db.user.findAll({
          where: empWhere,
          attributes: ['id', 'fullName', 'monthlySalary'],
          transaction
        })

        for (const emp of employees) {
          const dup = await db.expense.findOne({
            where: {
              store: resolvedStore,
              employeeId: emp.id,
              category: category.id,
              date: { [Op.gte]: start, [Op.lte]: end }
            },
            transaction
          })
          if (dup) {
            skipped += 1
            continue
          }

          // F22-B9-02: user.monthlySalary is DECIMAL(15,2) — Sequelize/pg
          // always round-trip DECIMAL as a numeric string with 2 decimal
          // places (e.g. "5000000.00"), which Postgres rejects when bound
          // straight into expense.amount (INTEGER). Same normalization
          // idiom already used for monetary values elsewhere
          // (batchService.js's cost_per_unit).
          const expense = await db.expense.create(
            {
              store: resolvedStore,
              expenseNumber: generateExpenseNumber(),
              category: category.id,
              description: `Gaji ${emp.fullName}`,
              amount: Math.round(Number(emp.monthlySalary) || 0),
              date: end,
              paymentMethod: paymentMethod || 'cash',
              notes: `Otomatis (penggajian ${monthLabel})`,
              payee: emp.fullName,
              employeeId: emp.id,
              status: 'approved',
              createdBy: req.user?.id
            },
            { transaction }
          )

          // Durable inside the same transaction as the salary expense row
          // above. This also resolves the pre-existing bug where
          // syncExpenseJournal(payload, { transaction }) silently ignored
          // its second argument (the function takes one object param) and
          // therefore never actually ran inside this transaction — the
          // outbox enqueue below correctly threads `transaction` because
          // enqueueAccountingJob's signature already takes it as one of
          // its own named fields.
          const job = await enqueueAccountingJob({
            jobType: 'expense_journal_sync',
            store: resolvedStore,
            referenceType: 'expense',
            referenceId: expense.id,
            payload: { expenseId: expense.id },
            transaction
          })
          journalJobs.push(job)

          created += 1
        }
      })

      for (const job of journalJobs) {
        const journalResult = await attemptJob(job)
        await recordImmediateAttempt(job, journalResult)
        if (!journalResult.ok) {
          console.error('Salary journal deferred to retry queue:', journalResult.error)
        }
      }

      createAudit(
        req,
        'create',
        'expense',
        null,
        `Generate salary expenses for ${monthLabel} (${created} created, ${skipped} skipped)`
      )

      return res.status(201).json({
        success: true,
        message: `Penggajian ${monthLabel}: ${created} dibuat, ${skipped} dilewati (sudah ada)`,
        data: { created, skipped, categoryId }
      })
    } catch (error) {
      console.log(error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  }
}

module.exports = expenseController
