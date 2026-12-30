'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// ENT-2 (DR-34, BR-ENT-004/005/006/008): the apps are told which modules the
// tenant owns, and the API of a disabled module answers 403 MODULE_DISABLED
// for every role, while core screens keep working.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { CATALOG, moduleForRequest, moduleKeys } = require('../utils/moduleCatalog')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const shops = {}
let platformToken

const as = (token, method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`)

const EXTRA = { laundry: { laundry: { serviceModel: 'pickup' } }, salon: { salon: { salonProfile: 'salon' } } }

// A real tenant with a real owner login, as the Console makes them.
const openShop = async (businessType) => {
  const key = `ent2-${uniq()}`
  created.keys.push(key)
  const res = await as(platformToken, 'post', '/platform/tenants/provision')
    .set('Idempotency-Key', key)
    .send({
      businessType,
      tenant: { code: `ent2-${uniq()}`, name: `Usaha ${businessType}`, plan: 'full' },
      outlet: { name: 'Outlet ENT2', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '21:00', ...EXTRA[businessType] },
      owner: { fullName: 'Owner ENT2', userName: `ent2_${uniq()}` }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  const credentials = { userName: res.body.owner.userName, password: res.body.credentials.password }
  const login = await request(app).post('/auth/login').send(credentials)
  expect(login.status).toBe(200)
  return { tenantId: res.body.tenant.id, store: res.body.outlet.id, token: login.body.token, credentials, login: login.body }
}

const setModules = async (shop, moduleOverrides, plan = 'full') => {
  const tenant = await db.tenant.findByPk(shop.tenantId)
  await tenant.update({ plan, moduleOverrides })
}

beforeAll(async () => {
  const admin = await db.user.create({
    userName: `ent2_admin_${uniq()}`,
    email: `ent2_${uniq()}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  created.users.push(admin.id)
  platformToken = await signSessionToken({ id: admin.id }, JWT_SECRET)
  for (const type of Object.keys(CATALOG)) shops[type] = await openShop(type)
}, 60000)

afterEach(async () => {
  for (const shop of Object.values(shops)) await setModules(shop, null)
})

afterAll(async () => {
  await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  await db.auditLog.destroy({ where: { userId: created.users }, force: true, __auditMaintenance: true })
  await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
  await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  // Reading the income statement creates the tenant's default accounts.
  await db.sequelize.query('DELETE FROM account WHERE "tenantId" IN (:ids)', { replacements: { ids: created.tenants } })
  await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

const disabled = (key) => ({ status: 403, body: expect.objectContaining({ code: 'MODULE_DISABLED', module: key }) })
const summary = (res) => ({ status: res.status, body: res.body })

// ---------------------------------------------------------------------------

describe('the API map of the catalogue', () => {
  const routes = []
  const mountOf = (layer) => {
    const m = layer.regexp.source.match(/^\^\\\/(.*?)\\\/\?\(\?=/)
    return m ? `/${m[1].replace(/\\\//g, '/')}` : ''
  }
  const walk = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) {
          routes.push([method.toUpperCase(), (prefix + layer.route.path).replace(/:[A-Za-z]+/g, '1')])
        }
      } else if (layer.name === 'router' && layer.handle.stack) walk(layer.handle.stack, prefix + mountOf(layer))
    }
  }
  walk(app._router.stack, '')

  test('every guarded path is a real route, so a renamed route cannot slip out of its module', () => {
    const dead = []
    for (const [type, { modules }] of Object.entries(CATALOG)) {
      for (const m of modules) {
        for (const entry of m.api) {
          const [method, path] = entry.includes(' ') ? entry.split(' ') : [null, entry]
          const target = path.replace(/:id/g, '1')
          const hit = routes.some(([verb, route]) => (!method || verb === method) && (route === target || route.startsWith(`${target}/`)))
          if (!hit) dead.push(`${type} ${m.key} ${entry}`)
        }
        for (const shared of m.sharedReads) {
          if (moduleForRequest(type, 'GET', shared) !== null) dead.push(`${type} ${m.key} shared ${shared}`)
          if (!routes.some(([verb, route]) => verb === 'GET' && (route === shared || route.startsWith(`${shared}/`)))) {
            dead.push(`${type} ${m.key} shared ${shared} is not a GET route`)
          }
        }
      }
    }
    expect(dead).toEqual([])
  })

  test('paths match by whole segment, the longest match wins, case does not help', () => {
    expect(moduleForRequest('fnb', 'GET', '/promo/campaigns')).toBe('promo')
    expect(moduleForRequest('fnb', 'GET', '/PROMO/Campaigns/')).toBe('promo')
    expect(moduleForRequest('fnb', 'HEAD', '/promo/campaigns')).toBe('promo')
    expect(moduleForRequest('fnb', 'GET', '/memberships/1')).toBeNull()
    expect(moduleForRequest('fnb', 'GET', '/stock-history/low-stock')).toBe('inventory')
    expect(moduleForRequest('fnb', 'POST', '/stock-history/auto-generate-po')).toBe('purchasing')
    expect(moduleForRequest('salon', 'POST', '/salon/appointments')).toBe('salon.appointment')
    expect(moduleForRequest('salon', 'POST', '/salon/appointments/7/complete')).toBeNull()
    expect(moduleForRequest('laundry', 'POST', '/cash-register/7/movement')).toBe('finance.cash')
    expect(moduleForRequest('laundry', 'GET', '/cash-register/7/movements')).toBeNull()
    expect(moduleForRequest('laundry', 'POST', '/accounting/owner-money')).toBe('finance.cash')
    expect(moduleForRequest('laundry', 'POST', '/accounting/opening-balance')).toBe('finance.cash')
  })

  test('selling, products, users and settings never belong to a module', () => {
    const core = [
      ['POST', '/order/create'], ['POST', '/order/quote'], ['POST', '/order/7/payments'], ['GET', '/order/get-orders'],
      ['POST', '/cash-register/open'], ['PUT', '/cash-register/close/7'], ['GET', '/cash-register/current'],
      ['POST', '/product/add-product'], ['PUT', '/product/edit-product'], ['GET', '/category/get-category-all'],
      ['GET', '/tax-config'], ['GET', '/type-payment'], ['GET', '/invoice'], ['GET', '/role'],
      ['POST', '/laundry/order'], ['POST', '/salon/checkout'], ['POST', '/salon/staff'], ['POST', '/bakery/orders'],
      ['GET', '/auth/context'], ['GET', '/location/get-location-mine'], ['GET', '/report/daily'], ['GET', '/report/sales-summary']
    ]
    for (const type of Object.keys(CATALOG)) {
      expect(core.filter(([method, path]) => moduleForRequest(type, method, path))).toEqual([])
    }
    // F&B "Daftar Pengguna" (core) creates accounts through /employee.
    expect(moduleForRequest('fnb', 'POST', '/employee/add-employee')).toBeNull()
  })
})

describe('a disabled module', () => {
  // [vertical, module, its own route, a core route, another module, that module's route]
  test.each([
    ['fnb', 'promo', '/promo/campaigns', '/category/get-category-all', '/queue/stats'],
    ['retail', 'promo', '/promo/campaigns', '/category/get-category-all', '/member-tier/get-all'],
    ['laundry', 'finance.pnl', '/accounting/income-statement', '/laundry/turnaround', '/promo/campaigns'],
    ['salon', 'hr', '/salon/positions', '/salon/services', '/salon/slots?date=2026-12-21&serviceIds=1'],
    ['bakery', 'bakery.production', '/bakery/production-plan?date=2026-12-21', '/bakery/orders', '/bakery/calendar?month=2026-12']
  ])('%s: %s answers 403, core and other modules do not, and it returns at once', async (type, key, own, core, other) => {
    const shop = shops[type]
    const url = (path) => `${path}${path.includes('?') ? '&' : '?'}store=${shop.store}`
    const get = async (path) => summary(await as(shop.token, 'get', url(path)))

    expect((await get(own)).body?.code).not.toBe('MODULE_DISABLED')
    await setModules(shop, { [key]: false })
    expect(await get(own)).toEqual(disabled(key))
    expect((await get(core)).status).toBe(200)
    expect((await get(other)).body?.code).not.toBe('MODULE_DISABLED')

    await setModules(shop, null)
    expect((await get(own)).body?.code).not.toBe('MODULE_DISABLED')
  })

  test('refuses writes but keeps the reads a core screen needs', async () => {
    const shop = shops.fnb
    await setModules(shop, { promo: false, membership: false, purchasing: false })
    const get = (path) => as(shop.token, 'get', `${path}?store=${shop.store}`)
    for (const path of ['/discount/get-discount', '/member/get-member', '/member-tier/get-all', '/supplier/get-supplier-all']) {
      expect([path, (await get(path)).body?.code]).not.toEqual([path, 'MODULE_DISABLED'])
    }
    const write = async (path) => summary(await as(shop.token, 'post', path).send({ store: shop.store }))
    expect(await write('/discount/add-new-discount')).toEqual(disabled('promo'))
    expect(await write('/member/add-new-member')).toEqual(disabled('membership'))
    expect(await write('/purchase-order/add')).toEqual(disabled('purchasing'))
  })

  test('wins over any role permission, but not over the platform team', async () => {
    const shop = shops.fnb
    await setModules(shop, { promo: false })
    const cashier = await db.user.create({
      userName: `ent2_kasir_${uniq()}`, email: `ent2_k_${uniq()}@test.com`, roleType: 'kasir', userType: 'user', store: shop.store, status: 'active'
    })
    created.users.push(cashier.id)
    const token = await signSessionToken({ id: cashier.id }, JWT_SECRET)
    const path = `/promo/campaigns?store=${shop.store}`
    expect(summary(await as(token, 'get', path))).toEqual(disabled('promo'))
    expect((await as(platformToken, 'get', path)).body?.code).not.toBe('MODULE_DISABLED')

    const grant = await db.platformAdmin.create({ userId: cashier.id, status: 'ACTIVE' })
    expect((await as(token, 'get', path)).body?.code).not.toBe('MODULE_DISABLED')
    await grant.destroy({ force: true })
  })

  test('an account without a login still gets 401, not a hint about modules', async () => {
    await setModules(shops.fnb, { promo: false })
    expect((await request(app).get('/promo/campaigns')).status).toBe(401)
  })
})

describe('tenants from before DR-34', () => {
  test('no plan and no overrides: nothing is refused in any vertical', async () => {
    for (const [type, shop] of Object.entries(shops)) {
      await setModules(shop, null, null)
      for (const m of CATALOG[type].modules) {
        for (const entry of m.api.filter((e) => !e.includes(' ') && !e.includes(':'))) {
          const res = await as(shop.token, 'get', `${entry}?store=${shop.store}`)
          expect([type, entry, res.body?.code]).not.toEqual([type, entry, 'MODULE_DISABLED'])
        }
      }
    }
  }, 60000)
})

describe('customers ordering by QR', () => {
  test('an outlet without the QR module takes no QR orders and no waiter calls', async () => {
    const { store } = shops.fnb
    const call = async (method, path, body) => summary(await request(app)[method](path).send(body))
    expect((await call('get', `/order/customer-menu?store=${store}`)).body?.code).not.toBe('MODULE_DISABLED')

    await setModules(shops.fnb, { 'fnb.qr': false })
    expect(await call('get', `/order/customer-menu?store=${store}`)).toEqual({
      status: 403,
      body: { success: false, code: 'MODULE_DISABLED', module: 'fnb.qr', message: 'Outlet sedang tidak menerima pesanan' }
    })
    expect(await call('post', '/order/customer-create', { store, items: [] })).toEqual(disabled('fnb.qr'))
    expect(await call('post', '/order/customer-quote', { store, items: [] })).toEqual(disabled('fnb.qr'))
    expect(await call('post', '/waiter-request/customer-create', { store, type: 'call' })).toEqual(disabled('fnb.qr'))
    expect((await call('get', `/order/customer-tax-rate?store=${store}`)).body?.code).not.toBe('MODULE_DISABLED')
  })

  test('verticals without a QR module are untouched', async () => {
    await setModules(shops.retail, null, 'small')
    const res = await request(app).get(`/order/customer-menu?store=${shops.retail.store}`)
    expect(res.body?.code).not.toBe('MODULE_DISABLED')
  })
})

describe('the apps are told which modules are on', () => {
  test('login and /auth/context, without a new login after a change', async () => {
    const shop = shops.laundry
    expect(shop.login.modules).toEqual(moduleKeys('laundry'))
    const context = async (token) => (await as(token, 'get', '/auth/context')).body.data.context.modules
    expect(await context(shop.token)).toEqual(moduleKeys('laundry'))

    await setModules(shop, { promo: false }, 'medium')
    const expected = ['expenses', 'finance.pnl', 'finance.cash', 'hr']
    expect(await context(shop.token)).toEqual(expected)
    const again = await request(app).post('/auth/login').send(shop.credentials)
    expect(again.body.modules).toEqual(expected)
    // The platform team belongs to no tenant: null = nothing is restricted.
    expect(await context(platformToken)).toBeNull()
  })

  test.each(['salon', 'bakery', 'booking'])('/%s/context', async (type) => {
    const shop = shops[type]
    await setModules(shop, null, 'small')
    const res = await as(shop.token, 'get', `/${type}/context`)
    expect(res.status).toBe(200)
    expect(res.body.modules).toEqual(CATALOG[type].modules.filter((m) => m.plans.includes('small')).map((m) => m.key))
  })

  test('the Console catalogue does not expose the API map', async () => {
    const res = await as(platformToken, 'get', '/platform/modules?businessType=fnb')
    expect(Object.keys(res.body.modules[0]).sort()).toEqual(['key', 'label', 'menus', 'phase2', 'plans'])
  })
})
