'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

// "Ganti usaha": one owner account, two businesses. After opening business B
// every screen reads and writes B only; going back returns to A.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const S = Date.now()
let n = 0

const mkBusiness = async (label, outlets = 1) => {
  const key = `${label}_${S}_${++n}`
  const tenant = await db.tenant.create({ code: `sw-${key}`.toLowerCase(), name: `SW ${key}` })
  const stores = []
  for (let i = 0; i < outlets; i++) {
    stores.push(await db.location.create({ name: `SW_${key}_${i}`, status: 'active', tenantId: tenant.id }))
  }
  return { tenant, stores }
}
const mkUser = async (store, roleType = 'super_admin') => {
  const name = `sw_${S}_${++n}`
  return db.user.create({
    userName: name, email: `${name}@test.com`, roleType, userType: 'admin', store: store?.id ?? null, status: 'active'
  })
}
const join = (user, business, role = 'tenant_admin') =>
  db.tenantMembership.create({ userId: user.id, tenantId: business.tenant.id, role, status: 'ACTIVE' })
const login = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const call = (token, method, url, body) => {
  const req = request(app)[method](url).set('Authorization', `Bearer ${token}`)
  return body ? req.send(body) : req
}
const open = (token, business) => call(token, 'post', '/auth/context/tenant', { tenantId: business.tenant.id })
const outletIds = async (token) => {
  const res = await call(token, 'get', '/location/get-location-all?page=1&limit=50')
  expect(res.status).toBe(200)
  return res.body.data.map((row) => Number(String(row.id).replace('loc-', '')))
}
const businesses = async (token) => (await call(token, 'get', '/auth/context')).body.data.context.businesses

let A, B, owner, token

beforeEach(async () => {
  A = await mkBusiness('bakso', 2)
  B = await mkBusiness('jahe', 2)
  owner = await mkUser(A.stores[0])
  await join(owner, A)
  await join(owner, B)
  token = await login(owner)
})
afterAll(() => db.sequelize.close())

const idsOf = (business) => business.stores.map((s) => s.id)

test('the owner sees both businesses, the home one first and in use', async () => {
  expect(await businesses(token)).toEqual([
    expect.objectContaining({ id: A.tenant.id, name: A.tenant.name, isHome: true, isActive: true, storeId: A.stores[0].id }),
    expect.objectContaining({ id: B.tenant.id, name: B.tenant.name, isHome: false, isActive: false, storeId: B.stores[0].id })
  ])
})

test('opening business B shows only B; going back shows only A', async () => {
  expect((await outletIds(token)).sort()).toEqual(idsOf(A).sort())

  const res = await open(token, B)
  expect(res.status).toBe(200)
  expect(res.body.data).toMatchObject({ activeTenantId: B.tenant.id, storeId: B.stores[0].id, storeName: B.stores[0].name })
  expect((await outletIds(token)).sort()).toEqual(idsOf(B).sort())
  expect((await businesses(token)).find((b) => b.isActive).id).toBe(B.tenant.id)

  expect((await open(token, A)).status).toBe(200)
  expect((await outletIds(token)).sort()).toEqual(idsOf(A).sort())
})

test('what is saved while B is open belongs to B, and A is out of reach', async () => {
  await open(token, B)
  const name = `Jahe ${S}`
  const own = await call(token, 'post', '/expense-category/add', { name, status: 'active', store: B.stores[1].id })
  expect(own.status).toBeLessThan(300)
  const saved = await db.expense_category.findOne({ where: { name } })
  expect(saved.store).toBe(B.stores[1].id)

  const other = await call(token, 'post', '/expense-category/add', { name: `Bocor ${S}`, status: 'active', store: A.stores[0].id })
  expect(other.status).toBe(403)
  expect(await db.expense_category.count({ where: { name: `Bocor ${S}` } })).toBe(0)
})

test('a new outlet made while B is open belongs to B', async () => {
  await open(token, B)
  const res = await call(token, 'post', '/location/add-new-location', {
    name: `Cabang Jahe ${S}_${n}`, category: 'Branch', status: 'active', address: 'Jl. 1', phoneNumber: '081200000000'
  })
  expect(res.status).toBe(201)
  expect((await db.location.findByPk(res.body.data.id)).tenantId).toBe(B.tenant.id)
})

test('saving the profile while B is open answers with the outlet in use', async () => {
  await open(token, B)
  const res = await call(token, 'put', '/auth/edit-user', { email: owner.email, userName: owner.userName, fullName: 'Pemilik' })
  expect(res.status).toBe(200)
  expect(res.body.user).toMatchObject({ store: B.stores[0].id, storeName: B.stores[0].name })
  expect((await db.user.findByPk(owner.id)).store).toBe(A.stores[0].id)
})

test('another login of the same owner keeps its own business', async () => {
  const second = await login(owner)
  await open(token, B)
  expect((await outletIds(second)).sort()).toEqual(idsOf(A).sort())
  expect((await db.user.findByPk(owner.id)).store).toBe(A.stores[0].id)
})

test('a business of someone else is refused and nothing changes', async () => {
  const C = await mkBusiness('orang')
  expect((await open(token, C)).body.code).toBe('FOREIGN_TENANT')
  expect((await outletIds(token)).sort()).toEqual(idsOf(A).sort())
})

test('being a cashier in B does not open B with owner reach', async () => {
  const C = await mkBusiness('kerja')
  await join(owner, C, 'cashier')
  expect((await businesses(token)).map((b) => b.id)).not.toContain(C.tenant.id)
  expect((await open(token, C)).status).toBe(403)
  expect((await outletIds(token)).sort()).toEqual(idsOf(A).sort())
})

test('a business without an outlet cannot be opened yet', async () => {
  const empty = await mkBusiness('kosong', 0)
  await join(owner, empty)
  const res = await open(token, empty)
  expect(res.status).toBe(409)
  expect(res.body.code).toBe('TENANT_HAS_NO_STORE')
})

test.each([
  ['membership ended', () => db.tenantMembership.update({ status: 'DEACTIVATED' }, { where: { userId: owner.id, tenantId: B.tenant.id } })],
  ['business suspended', () => db.tenant.update({ status: 'suspended' }, { where: { id: B.tenant.id } })]
])('%s while B is open: B is closed at once, A can still be opened', async (_, close) => {
  await open(token, B)
  await close()
  const denied = await call(token, 'get', '/location/get-location-all?page=1&limit=50')
  expect(denied.status).toBe(403)
  expect(denied.body.code).toBe('STALE_TENANT_CONTEXT')
  expect((await open(token, A)).status).toBe(200)
  expect((await outletIds(token)).sort()).toEqual(idsOf(A).sort())
})

test('an owner of one business has nothing to switch; a cashier gets no list', async () => {
  const single = await mkUser(A.stores[0])
  await join(single, A)
  expect(await businesses(await login(single))).toHaveLength(1)

  const cashier = await mkUser(A.stores[0], 'kasir')
  await join(cashier, A, 'cashier')
  await join(cashier, B, 'cashier')
  expect(await businesses(await login(cashier))).toEqual([])
})

test('the switch is written to the audit log of the opened business', async () => {
  await open(token, B)
  const row = await db.auditLog.findOne({ where: { userId: owner.id, entity: 'auth_context' }, order: [['id', 'DESC']] })
  expect(row).toMatchObject({ tenantId: B.tenant.id, store: B.stores[0].id })
})

test('a second business made by the owner has the same kind, so it is offered in the list', async () => {
  await A.tenant.update({ businessType: 'fnb' })
  const res = await call(token, 'post', '/tenants', { code: `sw-new-${S}`, name: 'SW Baru' })
  expect(res.status).toBe(201)
  expect((await db.tenant.findByPk(res.body.data.id)).businessType).toBe('fnb')
  expect((await businesses(token)).find((b) => b.name === 'SW Baru')).toMatchObject({ businessType: 'fnb', storeId: null })
})

test('a business without a type of its own takes the type of its outlet', async () => {
  await A.tenant.update({ businessType: 'fnb' })
  await B.stores[0].update({ businessType: 'fnb' })
  expect((await businesses(token)).map((b) => b.businessType)).toEqual(['fnb', 'fnb'])
})

describe('the first outlet of a second business', () => {
  const addOutlet = (tenantId, name) =>
    call(token, 'post', '/location/add-new-location', { name, status: 'active', tenantId })

  test('is made from the business in use, belongs to the named one, and opens it', async () => {
    const empty = await mkBusiness('soto', 0)
    await join(owner, empty)
    expect((await open(token, empty)).body.code).toBe('TENANT_HAS_NO_STORE')

    const res = await addOutlet(empty.tenant.id, `SW_soto_${S}`)
    expect(res.status).toBe(201)
    expect((await db.location.findByPk(res.body.data.id)).tenantId).toBe(empty.tenant.id)
    expect((await outletIds(token)).sort()).toEqual(idsOf(A).sort())

    expect((await open(token, empty)).status).toBe(200)
    expect(await outletIds(token)).toEqual([res.body.data.id])
  })

  test('is refused for a business of someone else, or one where the owner is only a cashier', async () => {
    const foreign = await mkBusiness('orang-lain', 0)
    const asCashier = await mkBusiness('kasir', 0)
    await join(owner, asCashier, 'cashier')
    for (const business of [foreign, asCashier]) {
      const res = await addOutlet(business.tenant.id, `SW_x_${business.tenant.id}`)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(await db.location.count({ where: { tenantId: business.tenant.id } })).toBe(0)
    }
  })
})

test('an older business without type and outlet counts as the same kind as the home one', async () => {
  await A.tenant.update({ businessType: 'fnb' })
  const empty = await mkBusiness('lama', 0)
  await join(owner, empty)
  expect((await businesses(token)).find((b) => b.id === empty.tenant.id).businessType).toBe('fnb')
})

describe('a second business takes over the plan and demo period', () => {
  const create = async (suffix) => {
    const res = await call(token, 'post', '/tenants', { code: `sw-${suffix}-${S}`, name: `SW ${suffix}` })
    expect(res.status).toBe(201)
    return db.tenant.findByPk(res.body.data.id)
  }

  test('of the business the owner is working in, not of the home one', async () => {
    const demoExpiresAt = new Date(Date.now() + 5 * 86400000)
    await A.tenant.update({ businessType: 'fnb', plan: 'full' })
    await B.tenant.update({
      businessType: 'fnb', plan: 'small', moduleOverrides: { promo: false }, isDemo: true, demoExpiresAt
    })
    expect((await open(token, B)).status).toBe(200)

    const made = await create('demo')
    expect(made).toMatchObject({ plan: 'small', moduleOverrides: { promo: false }, isDemo: true })
    expect(made.demoExpiresAt.getTime()).toBe(demoExpiresAt.getTime())
  })

  test('a normal business without a plan keeps every module and is no demo', async () => {
    await A.tenant.update({ businessType: 'fnb' })
    expect(await create('biasa')).toMatchObject({ plan: null, moduleOverrides: null, isDemo: false, demoExpiresAt: null })
  })

  test('the request cannot name another plan or end the demo', async () => {
    await A.tenant.update({ businessType: 'fnb', plan: 'small', isDemo: true })
    const res = await call(token, 'post', '/tenants', { code: `sw-akal-${S}`, name: 'SW akal', plan: 'full', isDemo: false })
    expect(await db.tenant.findByPk(res.body.data.id)).toMatchObject({ plan: 'small', isDemo: true })
  })
})
