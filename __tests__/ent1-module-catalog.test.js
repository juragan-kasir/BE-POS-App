'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// ENT-1 (DR-34, BR-ENT-001…007): module catalogue, plan + overrides per
// tenant, platform API, and the plan/modules chosen while provisioning.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const {
  CATALOG,
  PLANS,
  effectiveModules,
  moduleKeys,
  normalizeOverrides
} = require('../utils/moduleCatalog')
const { normalizePayload } = require('../api/service/tenantProvisioningService')
const { BUSINESS_TYPES } = require('../api/validation/platformSchemas')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const REASON = 'Ubah paket sesuai kontrak'

const mkUser = async (roleType) => {
  const user = await db.user.create({
    userName: `ent1_${uniq()}`,
    email: `ent1_${uniq()}@test.com`,
    roleType,
    userType: 'admin',
    store: null,
    status: 'active'
  })
  created.users.push(user.id)
  return user
}
const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

let admin
let token

// The platform write limiter allows 10 per minute per admin.
beforeEach(async () => {
  admin = await mkUser('super_admin')
  token = await tokenFor(admin)
})

afterAll(async () => {
  if (created.keys.length) {
    await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  }
  if (created.tenants.length) {
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  }
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.tenants.length) {
    await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
    await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  }
  await db.sequelize.close()
})

const as = (method, path, t = token) => request(app)[method](path).set('Authorization', `Bearer ${t}`)

const mkTenant = async (fields = {}) => {
  const tenant = await db.tenant.create({ code: `ent1-${uniq()}`, name: 'Usaha ENT1', businessType: 'fnb', status: 'active', ...fields })
  created.tenants.push(tenant.id)
  return tenant
}

const provisionBody = (tenant = {}, businessType = 'fnb') => ({
  businessType,
  tenant: { code: `ent1-${uniq()}`, name: 'Usaha ENT1', ...tenant },
  outlet: { name: 'Outlet ENT1', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '21:00' },
  owner: { fullName: 'Owner ENT1', userName: `ent1_own_${uniq()}` }
})
const provision = async (body, key = `ent1-${uniq()}`) => {
  created.keys.push(key)
  const res = await as('post', '/platform/tenants/provision').set('Idempotency-Key', key).send(body)
  if (res.status === 201) {
    created.tenants.push(res.body.tenant.id)
    created.users.push(res.body.owner.id)
  }
  return res
}

const FNB_MEDIUM = ['fnb.table', 'fnb.qr', 'fnb.kds', 'fnb.queue', 'sales.return', 'promo', 'membership', 'inventory', 'finance', 'hr']

describe('catalogue', () => {
  test('every vertical has a catalogue; each menu belongs to exactly one place', () => {
    expect(Object.keys(CATALOG).sort()).toEqual([...BUSINESS_TYPES].sort())
    for (const [type, { core, modules }] of Object.entries(CATALOG)) {
      const hrefs = [...core, ...modules.flatMap((m) => m.menus)].map((m) => m.href)
      expect([type, new Set(hrefs).size]).toEqual([type, hrefs.length])
      expect(new Set(modules.map((m) => m.key)).size).toBe(modules.length)
      for (const m of modules) {
        expect(m.menus.length).toBeGreaterThan(0)
        // A bigger plan never loses a module of a smaller one.
        expect(m.plans).toEqual(PLANS.slice(PLANS.indexOf(m.plans[0])))
      }
    }
  })

  test('effectiveModules: no plan = everything; plan preset; overrides win', () => {
    const all = moduleKeys('fnb')
    expect(effectiveModules({ businessType: 'fnb', plan: null, moduleOverrides: null })).toEqual(all)
    expect(effectiveModules({ businessType: null, plan: null, moduleOverrides: null })).toEqual(all)
    expect(effectiveModules({ businessType: 'fnb', plan: 'small' })).toEqual(['fnb.table'])
    expect(effectiveModules({ businessType: 'fnb', plan: 'medium' })).toEqual(FNB_MEDIUM)
    expect(effectiveModules({ businessType: 'fnb', plan: 'full' })).toEqual(all)
    expect(
      effectiveModules({ businessType: 'fnb', plan: 'medium', moduleOverrides: { hr: false, purchasing: true } })
    ).toEqual(all.filter((k) => (FNB_MEDIUM.includes(k) && k !== 'hr') || k === 'purchasing'))
  })

  test('normalizeOverrides keeps only real differences from the plan', () => {
    expect(normalizeOverrides('fnb', 'medium', { promo: true, hr: false })).toEqual({ hr: false })
    expect(normalizeOverrides('fnb', 'medium', { promo: true })).toBeNull()
    expect(normalizeOverrides('fnb', null, { promo: true, hr: false })).toEqual({ hr: false })
  })
})

describe('GET /platform/modules', () => {
  test('returns the catalogue with core menus, plans and menu preview', async () => {
    const res = await as('get', '/platform/modules?businessType=laundry')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      businessType: 'laundry',
      defaultPlan: 'medium',
      plans: [
        { key: 'small', label: 'Kecil' },
        { key: 'medium', label: 'Menengah' },
        { key: 'full', label: 'Lengkap' }
      ]
    })
    expect(res.body.core).toContainEqual({ href: '/cashier', label: 'Kasir' })
    expect(res.body.modules.find((m) => m.key === 'hr')).toEqual({
      key: 'hr',
      label: 'Karyawan & shift',
      plans: ['medium', 'full'],
      menus: [
        { href: '/management/employees', label: 'Karyawan' },
        { href: '/management/shifts', label: 'Rekap shift' }
      ],
      phase2: false
    })
  })

  test.each(['retail', 'salon', 'bakery'])('%s records expenses on every plan', async (type) => {
    const res = await as('get', `/platform/modules?businessType=${type}`)
    expect(res.status).toBe(200)
    expect(res.body.core).toContainEqual({ href: '/expenses', label: 'Pengeluaran' })
  })

  test('salon has cashier accounts as a core menu, also without the hr module', async () => {
    const res = await as('get', '/platform/modules?businessType=salon')
    expect(res.status).toBe(200)
    expect(res.body.core).toContainEqual({ href: '/employees', label: 'Akun Kasir' })
    expect(res.body.modules.find((m) => m.key === 'hr').plans).not.toContain('small')
  })

  test.each(['', '?businessType=apotek', '?businessType=constructor'])('unknown vertical %p → 400', async (query) => {
    const res = await as('get', `/platform/modules${query}`)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
  })
})

describe('tenant modules', () => {
  test('a tenant from before DR-34 has every module', async () => {
    const tenant = await mkTenant()
    const res = await as('get', `/platform/tenants/${tenant.id}/modules`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ businessType: 'fnb', plan: null, overrides: {}, effective: moduleKeys('fnb') })
    const detail = await as('get', `/platform/tenants/${tenant.id}`)
    expect(detail.body).toMatchObject({ plan: null, modulesCustomized: false })
  })

  test('PUT stores plan + real overrides and audits old/new with the reason', async () => {
    const tenant = await mkTenant()
    const res = await as('put', `/platform/tenants/${tenant.id}/modules`).send({
      plan: 'medium',
      overrides: { hr: false, purchasing: true, promo: true },
      reason: REASON
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ plan: 'medium', overrides: { hr: false, purchasing: true } })
    expect(res.body.overrides).not.toHaveProperty('promo')
    expect(res.body.effective).toContain('purchasing')
    expect(res.body.effective).not.toContain('hr')
    expect((await as('get', `/platform/tenants/${tenant.id}/modules`)).body).toEqual(res.body)

    const rows = await db.auditLog.findAll({ where: { tenantId: tenant.id, action: 'update_modules' } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ userName: admin.userName, reason: REASON, source: 'platform-console', entityId: tenant.id })
    expect(rows[0].oldValues).toMatchObject({ plan: null, overrides: {} })
    expect(rows[0].newValues).toMatchObject({ plan: 'medium', overrides: { hr: false, purchasing: true } })

    const list = await as('get', `/platform/tenants?search=${tenant.code}`)
    expect(list.body.items[0]).toMatchObject({ plan: 'medium', modulesCustomized: true })
  })

  test('saving the same setting again writes no audit row; plan null gives everything back', async () => {
    const tenant = await mkTenant({ plan: 'small' })
    const put = (body) => as('put', `/platform/tenants/${tenant.id}/modules`).send({ overrides: {}, reason: REASON, ...body })
    expect((await put({ plan: 'small' })).status).toBe(200)
    expect(await db.auditLog.count({ where: { tenantId: tenant.id } })).toBe(0)
    const all = await put({ plan: null })
    expect(all.body).toMatchObject({ plan: null, overrides: {}, effective: moduleKeys('fnb') })
    expect(await db.auditLog.count({ where: { tenantId: tenant.id, action: 'update_modules' } })).toBe(1)
  })

  test.each([
    ['unknown plan', { plan: 'jumbo', overrides: {}, reason: REASON }, 'plan'],
    ['plan missing', { overrides: {}, reason: REASON }, 'plan'],
    ['module of another vertical', { plan: 'medium', overrides: { 'salon.queue': true }, reason: REASON }, 'overrides.salon.queue'],
    ['core menu', { plan: 'medium', overrides: { '/home': false }, reason: REASON }, 'overrides./home'],
    ['prototype key', { plan: 'medium', overrides: { constructor: false }, reason: REASON }, 'overrides.constructor'],
    ['not a boolean', { plan: 'medium', overrides: { hr: 'off' }, reason: REASON }, 'overrides.hr'],
    ['reason too short', { plan: 'medium', overrides: {}, reason: 'ok' }, 'reason']
  ])('PUT refuses %s', async (_name, body, path) => {
    const tenant = await mkTenant()
    const res = await as('put', `/platform/tenants/${tenant.id}/modules`).send(body)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('VALIDATION_FAILED')
    expect(res.body.details.issues.map((i) => i.path)).toContain(path)
    await tenant.reload()
    expect([tenant.plan, tenant.moduleOverrides]).toEqual([null, null])
  })

  test('404 for an unknown tenant, 403 for a non-platform account', async () => {
    const body = { plan: 'medium', overrides: {}, reason: REASON }
    expect((await as('get', '/platform/tenants/999999999/modules')).status).toBe(404)
    expect((await as('put', '/platform/tenants/999999999/modules').send(body)).status).toBe(404)

    const tenant = await mkTenant()
    const plain = await tokenFor(await mkUser('admin'))
    for (const res of [
      await as('get', '/platform/modules?businessType=fnb', plain),
      await as('get', `/platform/tenants/${tenant.id}/modules`, plain),
      await as('put', `/platform/tenants/${tenant.id}/modules`, plain).send(body)
    ]) {
      expect(res.status).toBe(403)
    }
  })

  test('the list filters by plan; none = tenants without a plan', async () => {
    const mark = uniq()
    await mkTenant({ name: `Paket ${mark} A`, plan: 'small' })
    await mkTenant({ name: `Paket ${mark} B`, plan: null })
    const names = async (plan) =>
      (await as('get', `/platform/tenants?search=${mark}&plan=${plan}`)).body.items.map((t) => t.name).sort()
    expect(await names('small')).toEqual([`Paket ${mark} A`])
    expect(await names('none')).toEqual([`Paket ${mark} B`])
    expect(await names('')).toHaveLength(2)
  })
})

describe('provisioning', () => {
  test('without a plan a new tenant starts on Menengah', async () => {
    const res = await provision(provisionBody())
    expect(res.status).toBe(201)
    expect(res.body.tenant).toMatchObject({ plan: 'medium', modulesCustomized: false })
    const modules = await as('get', `/platform/tenants/${res.body.tenant.id}/modules`)
    expect(modules.body.effective).toEqual(FNB_MEDIUM)
  })

  test('the modules picked in the wizard are stored and survive a replay', async () => {
    const body = provisionBody({ plan: 'small', moduleOverrides: { promo: true, 'fnb.table': false, hr: false } })
    const key = `ent1-${uniq()}`
    const res = await provision(body, key)
    expect(res.status).toBe(201)
    expect(res.body.tenant).toMatchObject({ plan: 'small', modulesCustomized: true })
    const modules = await as('get', `/platform/tenants/${res.body.tenant.id}/modules`)
    expect(modules.body).toMatchObject({ plan: 'small', overrides: { promo: true, 'fnb.table': false }, effective: ['promo'] })

    const replay = await provision(body, key)
    expect(replay.status).toBe(200)
    expect(replay.body.tenant).toMatchObject({ id: res.body.tenant.id, plan: 'small', modulesCustomized: true })
  })

  test('refuses an unknown plan and a module of another vertical', async () => {
    const plan = await provision(provisionBody({ plan: 'jumbo' }))
    expect(plan.status).toBe(400)
    const res = await provision(provisionBody({ moduleOverrides: { 'bakery.production': true } }))
    expect(res.status).toBe(400)
    expect(res.body.details.issues.map((i) => i.path)).toEqual(['tenant.moduleOverrides.bakery.production'])
  })

  test('a request without a plan keeps its old idempotency shape', () => {
    expect(Object.keys(normalizePayload(provisionBody()).tenant)).toEqual(['code', 'name', 'city', 'phone', 'isDemo'])
  })
})
