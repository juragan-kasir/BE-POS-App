'use strict'
const { Op } = require('sequelize')
const db = require('../../db/models')
const { checkDay } = require('./ownerMoneyService')
const { PLACES, accountsFor, fail, formKey, lockRow, oneOf, post, saveOnce, text, undo, wholeAmount } = require('./wealthBooks')

// BR-FIN-012, BR-FIN-020: borrowed money is a debt (2300), never income.
// Paying it back lowers the debt; only the interest (6300) is an expense.
const DEBT = '2300'
const INTEREST = '6300'
// 'before': owed already when the books started, so it lowers the owner's
// capital instead of adding money now.
const RECEIVED_TO = { ...PLACES, before: '3000' }

const owedOn = (loan, payments) =>
  Number(loan.amount) - payments.filter((p) => p.status === 'active').reduce((sum, p) => sum + Number(p.principal), 0)

const paymentsOf = (loanId, transaction) =>
  db.loan_payment.findAll({ where: { loanId, status: 'active' }, transaction })

const create = async ({ store, body, userId }) => {
  const loan = {
    lender: text(body.lender, 'lender', { max: 100, required: true }),
    date: body.date,
    amount: wholeAmount(body.amount, 'amount'),
    receivedTo: oneOf(body.receivedTo, Object.keys(RECEIVED_TO), 'receivedTo'),
    dueDate: body.dueDate || null,
    notes: text(body.notes, 'notes') || null,
    idempotencyKey: formKey(body.idempotencyKey)
  }
  await checkDay(store, { date: loan.date })
  const { dueDate } = loan
  if (dueDate) {
    const time = /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? Date.parse(dueDate) : NaN
    const real = !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === dueDate
    if (!real || dueDate < loan.date) {
      throw fail(400, 'INVALID_DUE_DATE', 'dueDate must be a date on or after the loan', 'dueDate')
    }
  }
  const to = RECEIVED_TO[loan.receivedTo]
  const accounts = await accountsFor(store, [DEBT, to], userId)
  return saveOnce({
    model: 'loan',
    store,
    values: loan,
    write: async (transaction) => {
      const row = await db.loan.create({ ...loan, store, createdBy: userId }, { transaction })
      await post({
        store,
        accounts,
        date: loan.date,
        description: `Pinjaman dari ${loan.lender}`,
        sourceType: 'loan',
        referenceId: row.id,
        sides: [[to, loan.amount], [DEBT, -loan.amount]],
        userId,
        transaction
      })
      return row
    }
  })
}

const pay = async ({ store, id, body, userId }) => {
  const payment = {
    date: body.date,
    principal: wholeAmount(body.principal ?? 0, 'principal', { min: 0 }),
    interest: wholeAmount(body.interest ?? 0, 'interest', { min: 0 }),
    paidFrom: oneOf(body.paidFrom, Object.keys(PLACES), 'paidFrom'),
    notes: text(body.notes, 'notes') || null,
    idempotencyKey: formKey(body.idempotencyKey)
  }
  const { principal, interest, date } = payment
  if (principal + interest === 0) throw fail(400, 'INVALID_AMOUNT', 'Fill in the principal or the interest', 'principal')
  await checkDay(store, { date })
  const from = PLACES[payment.paidFrom]
  const accounts = await accountsFor(store, [DEBT, INTEREST, from], userId)
  return saveOnce({
    model: 'loan_payment',
    store,
    values: { ...payment, loanId: Number(id) },
    write: async (transaction) => {
      const loan = await lockRow('loan', { id, store }, transaction)
      if (date < loan.date) throw fail(400, 'BEFORE_LOAN', `The loan started on ${loan.date}`, 'date')
      const owed = owedOn(loan, await paymentsOf(loan.id, transaction))
      if (principal > owed) throw fail(422, 'MORE_THAN_OWED', `Only ${owed} is still owed`, 'principal')
      const row = await db.loan_payment.create({ ...payment, loanId: loan.id, store, createdBy: userId }, { transaction })
      await post({
        store,
        accounts,
        date,
        description: `Bayar pinjaman ${loan.lender}`,
        sourceType: 'loan_payment',
        referenceId: row.id,
        sides: [[DEBT, principal], [INTEREST, interest], [from, -(principal + interest)]],
        userId,
        transaction
      })
      return row
    }
  })
}

const cancelRow = (model, { store, id, userId, check }) =>
  db.sequelize.transaction(async (transaction) => {
    const row = await lockRow(model, { id, store }, transaction)
    await check?.(row, transaction)
    await undo({
      store,
      where: { sourceType: model, referenceId: row.id },
      sourceType: `${model}_reversal`,
      userId,
      transaction
    })
    return row.update({ status: 'cancelled' }, { transaction })
  })

const cancel = (args) =>
  cancelRow('loan', {
    ...args,
    check: async (loan, transaction) => {
      if ((await paymentsOf(loan.id, transaction)).length) {
        throw fail(409, 'LOAN_HAS_PAYMENTS', 'Cancel the payments of this loan first')
      }
    }
  })

const cancelPayment = (args) => cancelRow('loan_payment', args)

const shape = (loan) => {
  const payments = [...loan.payments].sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
  const active = payments.filter((p) => p.status === 'active')
  return {
    id: loan.id,
    lender: loan.lender,
    date: loan.date,
    amount: Number(loan.amount),
    receivedTo: loan.receivedTo,
    dueDate: loan.dueDate,
    notes: loan.notes || '',
    outstanding: owedOn(loan, payments),
    interestPaid: active.reduce((sum, p) => sum + Number(p.interest), 0),
    payments: active.map((p) => ({
      id: p.id,
      date: p.date,
      principal: Number(p.principal),
      interest: Number(p.interest),
      paidFrom: p.paidFrom,
      notes: p.notes || ''
    }))
  }
}

const list = async (store) => {
  const rows = await db.loan.findAll({
    where: { store, status: { [Op.ne]: 'cancelled' } },
    include: [{ model: db.loan_payment, as: 'payments' }],
    order: [['date', 'DESC'], ['id', 'DESC']]
  })
  return rows.map(shape)
}

module.exports = { cancel, cancelPayment, create, list, pay }
