'use strict'

const db = require('../../db/models')
const { isDemoExpired, demoExpiredBody } = require('../../utils/demoExpiry')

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

async function refuseExpiredDemoStore(req, res, next) {
  try {
    const storeId = await storeOf(req)
    if (!storeId) return next()
    const location = await db.location.findByPk(storeId, { attributes: ['id', 'tenantId'] })
    if (!location || location.tenantId == null) return next()
    const tenant = await db.tenant.findByPk(location.tenantId, { attributes: ['id', 'isDemo', 'demoExpiresAt'] })
    if (isDemoExpired(tenant)) {
      return res.status(403).json(demoExpiredBody(tenant.demoExpiresAt, OUTLET_CLOSED_MESSAGE))
    }
    return next()
  } catch (err) {
    return next(err)
  }
}

module.exports = { refuseExpiredDemoStore, OUTLET_CLOSED_MESSAGE }
