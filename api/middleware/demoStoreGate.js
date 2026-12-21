'use strict'

const db = require('../../db/models')
const { isDemoExpired, demoExpiredBody } = require('../../utils/demoExpiry')
const { effectiveModules, moduleKeys } = require('../../utils/moduleCatalog')
const { moduleDisabledBody } = require('../../utils/moduleGate')

// DR-33 (BR-ORG-011): customer QR ordering (/order/customer-*, BISA) for an
// outlet of an expired demo tenant is refused with 403 DEMO_EXPIRED. The
// outlet comes from ?store= / body.store, or from the QR order's public
// token. An outlet that cannot be resolved here is left to the handler,
// which validates it anyway.

const OUTLET_CLOSED_MESSAGE = 'Outlet sedang tidak menerima pesanan'

const positiveId = (value) => {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

const storeOf = async (req) => {
  const direct = positiveId(req.query?.store ?? req.body?.store)
  if (direct) return direct
  if (req.params?.token) {
    const order = await db.order.findOne({
      where: { publicToken: String(req.params.token), source: 'qr' },
      attributes: ['store']
    })
    return positiveId(order?.store)
  }
  return null
}

// The tenant of the outlet the customer is ordering from, or null.
const tenantOfRequest = async (req, attributes) => {
  const storeId = await storeOf(req)
  if (!storeId) return null
  const location = await db.location.findByPk(storeId, { attributes: ['id', 'tenantId'] })
  if (!location || location.tenantId == null) return null
  return db.tenant.findByPk(location.tenantId, { attributes })
}

// DR-34: a customer cannot order by QR or call a waiter at an outlet whose
// tenant does not own the QR module. Following an order that already exists,
// and the tax rate (the cashier reads it too), stay open.
async function refuseDisabledQr(req, res, next) {
  try {
    const tenant = await tenantOfRequest(req, ['id', 'businessType', 'plan', 'moduleOverrides'])
    if (tenant && moduleKeys(tenant.businessType).includes('fnb.qr') && !effectiveModules(tenant).includes('fnb.qr')) {
      return res.status(403).json(moduleDisabledBody('fnb.qr', OUTLET_CLOSED_MESSAGE))
    }
    return next()
  } catch (err) {
    return next(err)
  }
}

async function refuseExpiredDemoStore(req, res, next) {
  try {
    const tenant = await tenantOfRequest(req, ['id', 'isDemo', 'demoExpiresAt'])
    if (isDemoExpired(tenant)) {
      return res.status(403).json(demoExpiredBody(tenant.demoExpiresAt, OUTLET_CLOSED_MESSAGE))
    }
    return next()
  } catch (err) {
    return next(err)
  }
}

module.exports = { refuseExpiredDemoStore, refuseDisabledQr, OUTLET_CLOSED_MESSAGE }
