'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { Op } = require('sequelize')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'

// E-29 (REVIEW 3 / RV4-1): the "unassigned" branch of every category list
// must respect the caller tenant. Before this fix a store-bound owner saw
// every tenant's unassigned category (list, stats, search, public menu).
const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
const created = { categories: [], stores: [], users: [], tenants: [] }

const nextLocationId = async () => {
  const [rows] = await db.sequelize.query("SELECT nextval('location_id_seq') AS id")
  return Number(rows[0].id)
}

let tenantA, tenantB, storeA, storeB, ownerA, tokenA, catA, catB

beforeAll(async () => {
  tenantA = await db.tenant.create({ code: `RV4A_${stamp}`.toUpperCase(), name: `RV4 Tenant A ${stamp}` })
  tenantB = await db.tenant.create({ code: `RV4B_${stamp}`.toUpperCase(), name: `RV4 Tenant B ${stamp}` })
  created.tenants.push(tenantA.id, tenantB.id)

  storeA = await db.location.create({
    id: await nextLocationId(),
    name: `RV4 Store A ${stamp}`,
    status: 'active',
    tenantId: tenantA.id
  })
  storeB = await db.location.create({
    id: await nextLocationId(),
    name: `RV4 Store B ${stamp}`,
    status: 'active',
    tenantId: tenantB.id
  })
  created.stores.push(storeA.id, storeB.id)

  ownerA = await db.user.create({
    userName: `rv4_owner_${stamp}`,
    email: `rv4_owner_${stamp}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: storeA.id,
    status: 'active'
  })
  created.users.push(ownerA.id)
  await db.tenantMembership.create({
    userId: ownerA.id,
    tenantId: tenantA.id,
    role: 'tenant_admin',
    status: 'ACTIVE'
  })
  tokenA = await signSessionToken(
    { id: ownerA.id, userName: ownerA.userName, roleType: 'super_admin', store: storeA.id },
    JWT_SECRET
  )

  // Unassigned categories: no category_store row, only the owning tenant.
  // This is exactly what salon `categoryFor()` creates ("Rambut"/"Produk").
  catA = await db.category.create({
    name: `Rambut A ${stamp}`,
    tenantId: tenantA.id,
    status: 'active'
  })
  catB = await db.category.create({
    name: `Rambut B ${stamp}`,
    tenantId: tenantB.id,
    status: 'active'
  })
  created.categories.push(catA.id, catB.id)
})

afterAll(async () => {
  const tenantIds = created.tenants
  const products = await db.product.findAll({
    where: { tenantId: { [Op.in]: tenantIds } },
    attributes: ['id'],
    paranoid: false
  })
  const productIds = products.map((p) => p.id)
  if (productIds.length > 0) {
    await db.product_store.destroy({ where: { product: { [Op.in]: productIds } }, force: true })
    await db.product.destroy({ where: { id: { [Op.in]: productIds } }, force: true })
  }
  const categories = await db.category.findAll({
    where: { tenantId: { [Op.in]: tenantIds } },
    attributes: ['id'],
    paranoid: false
  })
  const categoryIds = categories.map((c) => c.id)
  if (categoryIds.length > 0) {
    await db.category_store.destroy({ where: { category: { [Op.in]: categoryIds } }, force: true })
    await db.category.destroy({ where: { id: { [Op.in]: categoryIds } }, force: true })
  }
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where: { id: created.stores }, force: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
})

const get = (path) =>
  request(app).get(path).set('Authorization', `Bearer ${tokenA}`)

describe('E-29 category tenant scope', () => {
  test('list /category/get-category-all excludes the other tenant, keeps own', async () => {
    const res = await get('/category/get-category-all?page=1&pageSize=100')
    expect(res.status).toBe(200)
    const names = res.body.data.map((c) => c.name)
    expect(names).toContain(catA.name)
    expect(names).not.toContain(catB.name)
  })

  test('search finds own, never the other tenant', async () => {
    const own = await get(`/category/get-category-all?page=1&pageSize=100&search=${encodeURIComponent(catA.name)}`)
    expect(own.status).toBe(200)
    expect(own.body.data.map((c) => c.name)).toEqual([catA.name])

    const foreign = await get(`/category/get-category-all?page=1&pageSize=100&search=${encodeURIComponent(catB.name)}`)
    expect(foreign.status).toBe(200)
    expect(foreign.body.data).toHaveLength(0)
  })

  test('stats count only the caller tenant', async () => {
    const expected = await db.category.count({ where: { tenantId: tenantA.id } })
    const res = await get('/category/get-category-all?page=1&pageSize=10')
    expect(res.status).toBe(200)
    expect(res.body.stats.total).toBe(expected)
  })

  test('public /order/customer-menu shows only the outlet tenant categories', async () => {
    const res = await request(app).get(`/order/customer-menu?store=${storeA.id}`)
    expect(res.status).toBe(200)
    const names = (res.body.data.categories || []).map((c) => c.name)
    expect(names).toContain(catA.name)
    expect(names).not.toContain(catB.name)
  })
})

describe('E-29 salon still sees its own "Rambut"/"Produk"', () => {
  let salonTenant, salonStore, salonOwner, salonToken

  beforeAll(async () => {
    salonTenant = await db.tenant.create({
      code: `RV4S_${stamp}`.toUpperCase(),
      name: `RV4 Salon ${stamp}`,
      businessType: 'salon'
    })
    created.tenants.push(salonTenant.id)
    const salonStoreId = await nextLocationId()
    salonStore = await db.location.create({
      id: salonStoreId,
      name: `RV4 Salon Outlet ${stamp}`,
      status: 'active',
      tenantId: salonTenant.id,
      businessType: 'salon',
      timezone: 'Asia/Jakarta',
      salonSettings: { openTime: '09:00', closeTime: '21:00', ownerPinHash: 'hash' }
    })
    created.stores.push(salonStore.id)
    salonOwner = await db.user.create({
      userName: `rv4_salon_${stamp}`,
      email: `rv4_salon_${stamp}@test.com`,
      roleType: 'super_admin',
      userType: 'admin',
      store: salonStore.id,
      status: 'active'
    })
    created.users.push(salonOwner.id)
    salonToken = await signSessionToken(
      { id: salonOwner.id, userName: salonOwner.userName, roleType: 'super_admin', store: salonStore.id },
      JWT_SECRET
    )
  })

  const service = (name) => ({
    name,
    category: 'Rambut',
    basePrice: 50000,
    serviceConfig: {
      durationMin: 45,
      bufferMin: 15,
      levelPrices: { junior: 50000, senior: 65000, master: 80000 },
      commission: { type: 'percent', value: 40 }
    },
    active: true
  })

  test('creating a service assigns its category to the tenant outlets', async () => {
    const res = await request(app)
      .post('/salon/services')
      .set('Authorization', `Bearer ${salonToken}`)
      .send(service(`Potong ${stamp}`))
    expect(res.status).toBe(201)

    const category = await db.category.findOne({
      where: { tenantId: salonTenant.id, name: 'Rambut' }
    })
    expect(category).not.toBeNull()

    const links = await db.category_store.findAll({
      where: { category: category.id, store: salonStore.id }
    })
    expect(links.length).toBe(1)
  })
})
