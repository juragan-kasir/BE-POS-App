'use strict'

const { Op } = require('sequelize')
const db = require('../../db/models')
const { generateExpenseNumber } = require('../../utils/expenseUtil')
const { getStoreLocalDate, getStoreDayBounds, DEFAULT_TIMEZONE } = require('../../utils/businessDate')
const { enqueueAccountingJob } = require('./accountingOutboxService')

// Daily wages: who came today, what each of them is paid, and one approved
// "Gaji" expense per person per day. An employee with a monthly salary is
// paid by the monthly run and never appears here.

class DailyWageError extends Error {
  constructor(statusCode, code, message) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

// The outlet's salary category (account 6100), created on first use.
async function salaryCategory(store, createdBy, transaction) {
  const found = await db.expense_category.findOne({
    where: { store, [Op.or]: [{ name: { [Op.iLike]: 'gaji' } }, { accountCode: '6100' }] },
    transaction
  })
  if (found || !transaction) return found
  return db.expense_category.create(
    { store, name: 'Gaji', description: 'Beban gaji karyawan', accountCode: '6100', status: 'active', createdBy },
    { transaction }
  )
}

const dayOf = async (store, date) => {
  const outlet = await db.location.findByPk(store, { attributes: ['timezone'] })
  const timezone = outlet?.timezone || DEFAULT_TIMEZONE
  const today = getStoreLocalDate(timezone)
  const day = date || today
  if (day > today) {
    throw new DailyWageError(400, 'WAGE_DATE_FUTURE', 'Wages cannot be recorded for a future date')
  }
  return { day, isToday: day === today, ...getStoreDayBounds(day, timezone) }
}

const dailyEmployeeWhere = (store) => ({
  store,
  userType: 'user',
  status: 'active',
  dailySalary: { [Op.gt]: 0 },
  [Op.or]: [{ monthlySalary: null }, { monthlySalary: 0 }]
})

// Salary expenses already recorded that day, by employee: made here or by hand.
const paidThatDay = async (store, category, employeeIds, { start, end }, transaction) => {
  if (!category || employeeIds.length === 0) return new Map()
  const rows = await db.expense.findAll({
    where: {
      store,
      category: category.id,
      employeeId: employeeIds,
      isActive: true,
      status: { [Op.ne]: 'rejected' },
      date: { [Op.between]: [start, end] }
    },
    attributes: ['id', 'employeeId', 'amount'],
    transaction
  })
  return new Map(rows.map((r) => [r.employeeId, r]))
}

async function listDailyWages({ store, date }) {
  const range = await dayOf(store, date)
  const employees = await db.user.findAll({
    where: dailyEmployeeWhere(store),
    attributes: ['id', 'fullName', 'userName', 'dailySalary'],
    order: [['fullName', 'ASC'], ['id', 'ASC']]
  })
  const ids = employees.map((e) => e.id)
  const [clockIns, paid] = await Promise.all([
    ids.length
      ? db.attendance.findAll({
          where: {
            userId: ids,
            type: 'check-in',
            status: { [Op.ne]: 'cancelled' },
            absenAt: { [Op.between]: [range.start, range.end] }
          },
          attributes: ['userId', 'absenAt'],
          order: [['absenAt', 'DESC']]
        })
      : [],
    paidThatDay(store, await salaryCategory(store), ids, range)
  ])
  // Newest first, so the earliest clock-in of the day is written last.
  const cameAt = new Map(clockIns.map((a) => [a.userId, a.absenAt]))
  return {
    date: range.day,
    employees: employees.map((e) => ({
      id: e.id,
      name: e.fullName || e.userName,
      dailySalary: Math.round(Number(e.dailySalary)),
      clockInAt: cameAt.get(e.id) || null,
      paidAmount: paid.get(e.id) ? Number(paid.get(e.id).amount) : null,
      expenseId: paid.get(e.id)?.id || null
    }))
  }
}

async function payDailyWages({ store, date, items, paymentMethod, userId }) {
  const range = await dayOf(store, date)
  const amounts = new Map(items.map((i) => [i.employeeId, i.amount]))
  return db.sequelize.transaction(async (transaction) => {
    // The lock makes a double click wait and then find the first payment.
    const employees = await db.user.findAll({
      where: { ...dailyEmployeeWhere(store), id: [...amounts.keys()] },
      attributes: ['id', 'fullName', 'userName'],
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE
    })
    if (employees.length !== amounts.size) {
      throw new DailyWageError(400, 'WAGE_EMPLOYEE_INVALID', 'An employee is not a daily-paid employee of this outlet')
    }
    const category = await salaryCategory(store, userId, transaction)
    const paid = await paidThatDay(store, category, employees.map((e) => e.id), range, transaction)
    // A past day is dated at its noon; today at the moment of paying.
    const paidAt = range.isToday ? new Date() : new Date(new Date(range.start).getTime() + 12 * 3600000)
    const jobs = []
    let created = 0
    let total = 0
    for (const employee of employees) {
      if (paid.has(employee.id)) continue
      const name = employee.fullName || employee.userName
      const amount = amounts.get(employee.id)
      const expense = await db.expense.create(
        {
          store,
          expenseNumber: generateExpenseNumber(),
          category: category.id,
          description: `Upah harian ${name}`,
          amount,
          date: paidAt,
          paymentMethod,
          notes: `Upah harian ${range.day}`,
          payee: name,
          employeeId: employee.id,
          status: 'approved',
          createdBy: userId
        },
        { transaction }
      )
      jobs.push(
        await enqueueAccountingJob({
          jobType: 'expense_journal_sync',
          store,
          referenceType: 'expense',
          referenceId: expense.id,
          payload: { expenseId: expense.id },
          transaction
        })
      )
      created += 1
      total += amount
    }
    return { date: range.day, created, skipped: employees.length - created, total, jobs }
  })
}

module.exports = { DailyWageError, salaryCategory, listDailyWages, payDailyWages }
