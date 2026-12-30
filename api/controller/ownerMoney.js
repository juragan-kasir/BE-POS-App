'use strict'
const { createAudit } = require('../../utils/auditLog')
const { answer: answerFor, fail } = require('../../utils/oneOutletHandler')
const cashRegister = require('./cashRegister')
const service = require('../service/ownerMoneyService')

const answer = (handler) => answerFor('owner money', handler)

module.exports = {
  // BR-FIN-018
  list: answer(async (req, res, store) => {
    const { startDate, endDate } = req.query
    const data = await service.overview({ store, startDate, endDate })
    res.status(200).json({ success: true, data })
  }),

  create: answer(async (req, res, store) => {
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

  cancel: answer(async (req, res, store) => {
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
