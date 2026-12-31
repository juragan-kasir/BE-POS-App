'use strict'

// BR-DEMO-002: what one self-service demo may hold (outlets, accounts,
// transactions). The limits are the current ones from the Console, and apply
// only to a tenant made by the website sign-up while it is still a demo: a
// demo made in the Console, or one that became a customer, has none.
//
// Same shape as utils/valueTooLong.js: model hooks refuse the write whichever
// app or controller it came from, and the responder names the reason.
const userContext = require('./userContext')

const CODE = 'DEMO_LIMIT_REACHED'
const LIMITS = {
  location: { key: 'maxOutlets', label: 'outlet' },
  user: { key: 'maxAccounts', label: 'akun' },
  order: { key: 'maxTransactions', label: 'transaksi' }
}

const bodyFor = ({ model, max }) => ({
  success: false,
  code: CODE,
  message: `Batas demo tercapai: maksimal ${max} ${LIMITS[model].label}. Hubungi tim Juragan Kasir untuk lanjut berlangganan.`,
  limit: LIMITS[model].key,
  max
})

const tenantIdOf = async (db, model, instance, transaction) => {
  if (model === 'location') return instance.tenantId ?? null
  if (!instance.store) return null
  const outlet = await db.location.findByPk(instance.store, {
    attributes: ['tenantId'],
    paranoid: false,
    transaction
  })
  return outlet?.tenantId ?? null
}

const COUNT = {
  location: (db, tenantId, transaction) =>
    db.location.count({ where: { tenantId }, transaction }),
  // Every transaction ever made counts, a cancelled or deleted one too.
  order: async (db, tenantId, transaction) => {
    const outlets = await outletIds(db, tenantId, transaction)
    return db.order.count({
      where: { store: outlets },
      paranoid: false,
      transaction
    })
  },
  // Staff belong to an outlet, owners to the tenant.
  user: async (db, tenantId, transaction) => {
    const [outlets, members] = await Promise.all([
      outletIds(db, tenantId, transaction),
      db.tenantMembership.findAll({
        where: { tenantId, status: 'ACTIVE' },
        attributes: ['userId'],
        transaction
      })
    ])
    const { Op } = db.Sequelize
    return db.user.count({
      where: {
        [Op.or]: [{ store: outlets }, { id: members.map((m) => m.userId) }]
      },
      transaction
    })
  }
}

const outletIds = async (db, tenantId, transaction) =>
  (
    await db.location.findAll({
      where: { tenantId },
      attributes: ['id'],
      paranoid: false,
      transaction
    })
  ).map((row) => row.id)

async function check(db, model, instance, transaction) {
  const context = userContext.getStore()
  if (context?.skipDemoLimits) return
  const tenantId = await tenantIdOf(db, model, instance, transaction)
  if (tenantId == null) return
  const tenant = await db.tenant.findByPk(tenantId, {
    attributes: ['isDemo'],
    transaction
  })
  if (tenant?.isDemo !== true) return
  // The lock lets one write per demo count at a time (needs a transaction).
  const signup = await db.demoSignup.findOne({
    where: { tenantId },
    attributes: ['id'],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {})
  })
  if (!signup) return

  const { readSettings } = require('../api/service/platformSettings')
  const max = (await readSettings(transaction)).demo.value[LIMITS[model].key]
  if ((await COUNT[model](db, tenantId, transaction)) < max) return
  const found = { model, max }
  if (context) context.demoLimit = found
  throw Object.assign(new Error(bodyFor(found).message), {
    code: CODE,
    statusCode: 409,
    demoLimit: found
  })
}

function installDemoLimitHooks(db) {
  for (const model of Object.keys(LIMITS)) {
    db[model].addHook('beforeCreate', (instance, options) =>
      check(db, model, instance, options.transaction)
    )
  }
  // An existing account moved into an outlet of the demo.
  db.user.addHook('beforeUpdate', async (instance, options) => {
    if (!instance.changed('store') || !instance.store) return
    const [before, after] = await Promise.all(
      [instance.previous('store'), instance.store].map((store) =>
        tenantIdOf(db, 'user', { store }, options.transaction)
      )
    )
    if (before !== after) await check(db, 'user', instance, options.transaction)
  })
}

// Express: a handler that failed because of the limit answers 409 with the
// reason. Not 403: the apps read that as "no access".
const demoLimitResponder = (_req, res, next) => {
  const context = userContext.getStore()
  const json = res.json.bind(res)
  res.json = (body) => {
    if (res.statusCode >= 400 && context?.demoLimit) {
      res.status(409)
      return json(bodyFor(context.demoLimit))
    }
    return json(body)
  }
  next()
}

// The platform team may give a demo more than the visitor can take.
const skipDemoLimits = (_req, _res, next) => {
  const context = userContext.getStore()
  if (context) context.skipDemoLimits = true
  next()
}

module.exports = {
  CODE,
  bodyFor,
  installDemoLimitHooks,
  demoLimitResponder,
  skipDemoLimits
}
