'use strict'
const { createAudit } = require('../../utils/auditLog')
const cashRegister = require('./cashRegister')
const service = require('../service/ownerMoneyService')

const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

const storeOf = (req) => {
  const store = Number(req.storeId)
  const several = Array.isArray(req.storeIds) && req.storeIds.length > 1
  if (!several && Number.isInteger(store) && store > 0) return store
  throw fail(400, 'STORE_REQUIRED', 'Choose one outlet')
}

const answer = (handler) => async (req, res) => {
  try {
    await handler(req, res)
  } catch (error) {
    if (error.status) {
      const { code, message, field } = error
      return res.status(error.status).json({ success: false, code, message, ...(field && { field }) })
    }
    console.error('owner money error:', error)
    return res.status(500).json({ success: false, message: 'Internal server error' })
  }
}

module.exports = {
  // BR-FIN-018
  list: answer(async (req, res) => {
    const { startDate, endDate } = req.query
    const data = await service.overview({ store: storeOf(req), startDate, endDate })
    res.status(200).json({ success: true, data })
  }),

  create: answer(async (req, res) => {
    const store = storeOf(req)
    const money = service.read(req.body || {})
    await service.checkDay(store, money)

    if (money.from === 'drawer' || money.to === 'drawer') {
      const register = await service.openRegister(store)
      if (!register) throw fail(409, 'DRAWER_CLOSED', 'Open the drawer first, or choose another place')
      // Same path as a movement typed on the drawer page: approval limit,
      // idempotency, audit and journal all apply.
      req.params = { ...req.params, id: register.id }
      req.body = service.toMovement(money)
      return cashRegister.createMovement(req, res)
    }

    const { entry, replayed } = await service.record({ store, money, userId: req.user?.id })
    if (!replayed) {
      createAudit(req, 'create', 'journal_entry', entry.id, `Recorded ${money.kind} ${entry.entryNumber}`)
    }
    return res.status(replayed ? 200 : 201).json({
      success: true,
      data: { id: `books-${entry.id}`, status: 'active', entryNumber: entry.entryNumber }
    })
  }),

  cancel: answer(async (req, res) => {
    const store = storeOf(req)
    const [, source, id] = /^(books|drawer)-(\d{1,9})$/.exec(req.params.id) || []
    if (!source) throw fail(404, 'NOT_FOUND', 'Entry not found')
    if (source === 'drawer') {
      req.params = { ...req.params, id: Number(id) }
      req.body = { notes: '' }
      return cashRegister.reverseMovement(req, res)
    }
    const { entry, reversal } = await service.cancel({ store, id: Number(id), userId: req.user?.id })
    createAudit(req, 'delete', 'journal_entry', entry.id, `Cancelled ${entry.entryNumber} with ${reversal.entryNumber}`)
    return res.status(200).json({ success: true, data: { id: req.params.id, status: 'reversed' } })
  })
}
