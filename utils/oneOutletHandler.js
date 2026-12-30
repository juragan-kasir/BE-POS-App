'use strict'

const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

// The Finance pages write for one outlet: an owner on "Semua toko" picks one.
const outletOf = (req) => {
  const store = Number(req.storeId)
  const several = Array.isArray(req.storeIds) && req.storeIds.length > 1
  if (!several && Number.isInteger(store) && store > 0) return store
  throw fail(400, 'STORE_REQUIRED', 'Choose one outlet')
}

/** Known refusals carry a status and a code; the rest is a server error. */
const answer = (label, handler) => async (req, res) => {
  try {
    await handler(req, res, outletOf(req))
  } catch (error) {
    if (error.status) {
      const { code, message, field } = error
      return res.status(error.status).json({ success: false, code, message, ...(field && { field }) })
    }
    console.error(`${label} error:`, error)
    return res.status(500).json({ success: false, message: 'Internal server error' })
  }
}

module.exports = { answer, fail }
