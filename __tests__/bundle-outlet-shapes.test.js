'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// F-BUNDLE-1 (follow-up of F-PROMO-1, 2026-12-22): the app sends the outlet of
// a bundle as text (`store: "7"`) or null for "Semua Toko". Every screen that
// offers bundles must agree on where one is sold, and "all outlets" means the
// outlets of that business, never another one.
const crypto = require('crypto')
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = (k) => `fbundle1_${k}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const shops = []
let a
let b

const openShop = async (outlets) => {
  const tenant = await db.tenant.create({ code: uniq('t'), name: uniq('Tenant') })
  const stores = []
  for (let i = 0; i < outlets; i++) stores.push(await db.location.create({ name: uniq('S'), status: 'active', tenantId: tenant.id }))
  const owner = await db.user.create({
    userName: uniq('owner'), email: `${uniq('owner')}@test.com`, roleType: 'super_admin', userType: 'admin', status: 'active', store: stores[0].id
  })
  await db.tenantMembership.create({ userId: owner.id, tenantId: tenant.id, role: 'tenant_admin', status: 'ACTIVE' })
  const category = await db.category.create({ name: uniq('Kat') })
  const product = await db.product.create({ nameProduct: uniq('Nasi'), category: category.id, price: 10000, stock: 50, status: 'active' })
  for (const s of stores) {
    await db.product_store.create({ product: product.id, store: s.id })
    await db.product_store_stock.create({ product: product.id, store: s.id, stock: 50 })
    await db.taxConfig.create({ store: s.id, name: uniq('PPN'), rate: 0, type: 'ppn', status: 'active' })
  }
  const shop = { tenant, stores, owner, category, product, token: await signSessionToken({ id: owner.id, roleType: 'super_admin', store: stores[0].id }, JWT_SECRET) }
  shops.push(shop)
  return shop
}

const as = (shop, method, path) => request(app)[method](path).set({ Authorization: `Bearer ${shop.token}` })
const addBundle = async (shop, store, extra = {}) => {
  const res = await as(shop, 'post', '/product-bundle/create').send({
    name: uniq('Paket'), bundlePrice: 8000, minQuantity: 1, isAvailable: true, status: 'active', store,
    items: [{ product: shop.product.id, quantity: 1, unitPrice: 10000 }], ...extra
  })
  expect([res.status, res.body.message]).toEqual([201, expect.anything()])
  return res.body.data.id
}
// Where a bundle shows up for one outlet: owner's list, cashier grid, QR menu, and whether each channel sells it.
const seenAt = async (shop, store, id) => {
  const has = (rows) => (rows || []).some((r) => r.id === id)
  const line = { bundleId: id, quantity: 1, product: shop.product.id }
  return {
    list: has((await as(shop, 'get', `/product-bundle/get-all?store=${store}&limit=100`)).body.data?.items),
    grid: has((await as(shop, 'get', `/product/get-product-by-super-admin?store=${store}`)).body.bundles),
    qr: has((await request(app).get(`/product-bundle/customer-active?store=${store}`)).body.data?.items),
    sold: (await as(shop, 'post', '/order/quote').send({ store, items: [line] })).status === 200,
    qrSold: (await request(app).post('/order/customer-quote').send({ store, items: [{ bundleId: id, quantity: 1 }] })).status === 200
  }
}
const everywhere = { list: true, grid: true, qr: true, sold: true, qrSold: true }
const nowhere = { list: false, grid: false, qr: false, sold: false, qrSold: false }

beforeAll(async () => {
  a = await openShop(2)
  b = await openShop(1)
}, 60000)

afterAll(async () => {
  for (const s of shops) {
    const store = s.stores.map((x) => x.id)
    const items = await db.product_bundle_item.findAll({ where: { product: s.product.id }, paranoid: false })
    await db.product_bundle_item.destroy({ where: { product: s.product.id }, force: true })
    await db.product_bundle.destroy({ where: { id: items.map((i) => i.bundleId) }, force: true })
    await db.taxConfig.destroy({ where: { store }, force: true })
    await db.product_store.destroy({ where: { product: s.product.id }, force: true })
    await db.product_store_stock.destroy({ where: { product: s.product.id }, force: true })
    await db.product.destroy({ where: { id: s.product.id }, force: true })
    await db.category.destroy({ where: { id: s.category.id }, force: true })
    await db.tenantMembership.destroy({ where: { userId: s.owner.id }, force: true })
    await db.authorizationContextSession.destroy({ where: { userId: s.owner.id } })
    await db.user.destroy({ where: { id: s.owner.id }, force: true })
    await db.location.destroy({ where: { id: store }, force: true })
    await db.tenant.destroy({ where: { id: s.tenant.id }, force: true })
  }
})

test.each([['text, as the app sends it', String], ['a number', Number]])('one outlet, %s: shown and sold there only', async (_name, shape) => {
  const [here, there] = a.stores.map((s) => s.id)
  const id = await addBundle(a, shape(here))
  expect(await seenAt(a, here, id)).toEqual(everywhere)
  expect(await seenAt(a, there, id)).toEqual(nowhere)
})

test('"Semua Toko": every outlet of the business, no other business', async () => {
  const id = await addBundle(a, null)
  for (const s of a.stores) expect(await seenAt(a, s.id, id)).toEqual(everywhere)
  expect(await seenAt(b, b.stores[0].id, id)).toEqual(nowhere)
})

test('the owner opens and edits both kinds; another business gets 404', async () => {
  const get = async (shop, id) => (await as(shop, 'get', `/product-bundle/get-by-id/${id}`)).status
  const here = a.stores[0].id
  for (const store of [String(here), null]) {
    const id = await addBundle(a, store)
    expect([await get(a, id), await get(b, id)]).toEqual([200, 404])
    // From one outlet to all outlets and back, without leaving the business.
    for (const next of [null, String(here)]) {
      const res = await as(a, 'put', `/product-bundle/update/${id}`).send({ store: next })
      expect([res.status, (await db.product_bundle.findByPk(id)).tenantId]).toEqual([200, a.tenant.id])
      expect((await seenAt(a, here, id)).grid).toBe(true)
    }
    const stolen = await as(b, 'put', `/product-bundle/update/${id}`).send({ store: b.stores[0].id })
    expect(stolen.status).toBe(404)
  }
})

test('a "Semua Toko" bundle saved before its business was recorded still belongs to who sells the product', async () => {
  const id = await addBundle(a, null)
  await db.product_bundle.update({ tenantId: null }, { where: { id }, hooks: false })
  expect(await seenAt(a, a.stores[0].id, id)).toEqual(everywhere)
  expect(await seenAt(b, b.stores[0].id, id)).toEqual(nowhere)
})

test('a random code already in use is drawn again, not a failed save', async () => {
  const draws = [1234, 1234, 5678]
  const rnd = jest.spyOn(crypto, 'randomInt').mockImplementation(() => draws.shift() ?? 9999)
  const old = jest.spyOn(Math, 'random').mockReturnValue(0.1234)
  try {
    const first = await db.product_bundle.findByPk(await addBundle(a, null))
    const second = await db.product_bundle.findByPk(await addBundle(a, null))
    expect([first.sku.slice(-5), second.sku.slice(-5)]).toEqual(['-1234', '-5678'])
  } finally {
    rnd.mockRestore()
    old.mockRestore()
  }
})
