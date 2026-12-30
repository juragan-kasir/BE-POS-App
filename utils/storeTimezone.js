const { Op } = require('sequelize')
const db = require('../db/models')
const { DEFAULT_TIMEZONE, isValidTimezone, toStoreRangeBound } = require('./businessDate')

// The IANA timezone a store keeps its business day in (location.timezone),
// falling back to DEFAULT_TIMEZONE for no store, an unknown store or an
// invalid value. Pass the caller's transaction when it holds one: a lookup
// outside it takes a second pool connection, and N concurrent transactions
// each waiting for that second connection starve a pool of N.
const resolveStoreTimezone = async (store, { transaction } = {}) => {
  if (!store) return DEFAULT_TIMEZONE
  const location = await db.location.findByPk(store, { attributes: ['timezone'], transaction })
  return isValidTimezone(location?.timezone) ? location.timezone : DEFAULT_TIMEZONE
}

/**
 * The createdAt condition of a list filtered by day, or undefined without
 * dates. A plain YYYY-MM-DD is the outlet's day: reading it on the server's
 * clock (UTC) puts a sale of 01:00 WIB on yesterday.
 */
const createdOnDays = async (store, from, to) => {
  if (!from && !to) return undefined
  const timezone = await resolveStoreTimezone(store)
  return {
    ...(from && { [Op.gte]: toStoreRangeBound(from, timezone, 'start') }),
    ...(to && { [Op.lte]: toStoreRangeBound(to, timezone, 'end') })
  }
}

module.exports = { createdOnDays, resolveStoreTimezone }
