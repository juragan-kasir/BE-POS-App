'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// ENT-11 (DR-34, owner 2026-12-21): with the Promo module off, promos that
// are still running stop applying everywhere a price is worked out (counter,
// QR, laundry), and Goods Receipt belongs to Pembelian because the app can
// only receive goods against a purchase order.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { CATALOG, moduleForRequest, effectiveModules } = require('../utils/moduleCatalog')
const { evaluateLaundryPromos } = require('../api/service/laundryPromo')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const PRICE = 100000
const shops = []

const openShop = async (businessType) => {
  const tenant = await db.tenant.create({ code: `ent11-${uniq()}`, name: 'ENT11', businessType, plan: 'full' })
  const outlet = await db.location.create({ nameStore: 'ENT11', tenantId: tenant.id, status: 'active', timezone: 'Asia/Jakarta' })
  const owner = await db.user.create({
    userName: `ent11_${uniq()}`, email: `ent11_${uniq()}@test.com`, roleType: 'admin', userType: 'user', store: outlet.id, status: 'active'
  })
  await tenant.update({ ownerId: owner.id })
  await db.tenantMembership.create({ userId: owner.id, tenantId: tenant.id, role: 'tenant_admin', status: 'ACTIVE' })
  await db.taxConfig.create({ name: 'PPN', type: 'ppn', rate: 0, status: 'active', store: outlet.id })
  const category = await db.category.create({ name: `Kat ${uniq()}`, store: [outlet.id], status: 'active' })
  const product = await db.product.create({
    nameProduct: `Nasi ${uniq()}`, price: PRICE, store: [outlet.id], category: category.id, status: 'active',
    isAvailable: true, isAvailableHariIni: true, stock: 100
  })
  await db.product_store_stock.create({ product: product.id, store: outlet.id, stock: 100 })
  const day = 24 * 3600 * 1000
  const campaign = await db.promo_campaign.create({
    name: 'Promo jalan', type: 'automatic', status: 'active', tenantId: tenant.id, store: [outlet.id],
    startDate: new Date(Date.now() - day), endDate: new Date(Date.now() + day), priority: 1
  })
  await db.promo_reward.create({ campaignId: campaign.id, rewardType: 'discount_percentage', rewardValue: 10, isActive: true })
  const code = `HEMAT${uniq()}`.toUpperCase()
  const discount = await db.discount.create({ name: 'Voucher', code, type: 'percent', value: 20, store: outlet.id, status: 'active' })
  const bundle = await db.product_bundle.create({
    name: 'Paket', sku: `B${uniq()}`, bundlePrice: 50000, originalPrice: PRICE, store: [outlet.id], status: 'active', isAvailable: true
  })
  await db.product_bundle_item.create({ bundleId: bundle.id, product: product.id, quantity: 1, unitPrice: PRICE })
  const shop = { tenant, outlet, owner, category, product, campaign, code, discount, bundle, token: await signSessionToken({ id: owner.id }, JWT_SECRET) }
  shops.push(shop)
  return shop
}

const setPromo = (shop, on) => shop.tenant.update({ plan: 'full', moduleOverrides: on ? null : { promo: false } })

let fnb
beforeAll(async () => {
  fnb = await openShop('fnb')
}, 60000)

afterAll(async () => {
  for (const s of shops) {
    await db.product_bundle_item.destroy({ where: { bundleId: s.bundle.id }, force: true })
    await db.product_bundle.destroy({ where: { id: s.bundle.id }, force: true })
    await db.promo_reward.destroy({ where: { campaignId: s.campaign.id }, force: true })
    await db.promo_campaign.destroy({ where: { id: s.campaign.id }, force: true })
    await db.discount.destroy({ where: { id: s.discount.id }, force: true })
    await db.product_store_stock.destroy({ where: { product: s.product.id }, force: true })
    await db.product.destroy({ where: { id: s.product.id }, force: true })
    await db.category.destroy({ where: { id: s.category.id }, force: true })
    await db.taxConfig.destroy({ where: { store: s.outlet.id }, force: true })
    await s.tenant.update({ ownerId: null })
    await db.tenantMembership.destroy({ where: { userId: s.owner.id }, force: true })
    await db.user.destroy({ where: { id: s.owner.id }, force: true })
    await db.location.destroy({ where: { id: s.outlet.id }, force: true })
    await db.tenant.destroy({ where: { id: s.tenant.id }, force: true })
  }
  await db.sequelize.close()
})

const counterQuote = async (extra = {}, items = [{ product: fnb.product.id, quantity: 1 }]) =>
  request(app).post('/order/quote').set('Authorization', `Bearer ${fnb.token}`).send({ store: fnb.outlet.id, items, ...extra })
const qrQuote = async (items = [{ productId: fnb.product.id, quantity: 1 }]) =>
  request(app).post('/order/customer-quote').send({ store: fnb.outlet.id, items })
const summary = (res) => [res.status, res.body.data?.totalPrice ?? res.body]
const discountOf = (res) => [res.status, res.body?.data?.discountAmount]

describe('Promo module off', () => {
  test('counter: running campaign, chosen discount and voucher code stop, and come back with the module', async () => {
    await setPromo(fnb, true)
    expect(discountOf(await counterQuote())).toEqual([200, 10000])
    expect(discountOf(await counterQuote({ discountId: fnb.discount.id }))).toEqual([200, 20000])
    expect(discountOf(await counterQuote({ promoCode: fnb.code }))).toEqual([200, 20000])

    await setPromo(fnb, false)
    for (const extra of [{}, { discountId: fnb.discount.id }, { promoCode: fnb.code }]) {
      const res = await counterQuote(extra)
      expect(discountOf(res)).toEqual([200, 0])
      expect(res.body.data).toMatchObject({ discountSource: 'none', totalPrice: PRICE })
    }

    await setPromo(fnb, true)
    expect(discountOf(await counterQuote())).toEqual([200, 10000])
  })

  test('QR: the diner is neither shown nor charged a promo', async () => {
    const shown = async () => (await request(app).get(`/promo/customer-active?store=${fnb.outlet.id}`)).body.data.length
    await setPromo(fnb, true)
    expect(discountOf(await qrQuote())).toEqual([200, 10000])
    expect(await shown()).toBe(1)
    await setPromo(fnb, false)
    expect(discountOf(await qrQuote())).toEqual([200, 0])
    expect(await shown()).toBe(0)
  })

  test('bundles are neither offered nor sold, at the counter and by QR', async () => {
    const offered = async () => {
      const menu = await request(app).get(`/product-bundle/customer-active?store=${fnb.outlet.id}`)
      const till = await request(app).get(`/product/get-product-by-super-admin?store=${fnb.outlet.id}`).set('Authorization', `Bearer ${fnb.token}`)
      return [menu.body.data.items.length, till.body.bundles?.length]
    }
    const line = { bundleId: fnb.bundle.id, quantity: 1 }
    await setPromo(fnb, true)
    expect(await offered()).toEqual([1, 1])
    expect(summary(await counterQuote({}, [{ ...line, product: fnb.product.id }]))).toEqual([200, 45000]) // minus the running 10 % campaign
    expect((await qrQuote([line])).status).toBe(200)
    await setPromo(fnb, false)
    expect(await offered()).toEqual([0, 0])
    const sale = await counterQuote({}, [{ ...line, product: fnb.product.id }])
    expect([sale.status, sale.body.code]).toEqual([400, 'BUNDLE_NOT_AVAILABLE'])
    expect((await qrQuote([line])).status).toBe(400)
  })

  test('laundry: no automatic promo, and a typed code is refused', async () => {
    const shop = await openShop('laundry')
    const run = (promoCode) => evaluateLaundryPromos({
      store: shop.outlet.id, tenantId: shop.tenant.id, lines: [{ productId: shop.product.id, subtotal: PRICE }], promoCode
    })
    await setPromo(shop, true)
    expect((await run()).discountAmount).toBe(10000)
    await setPromo(shop, false)
    expect(await run()).toEqual({ discounts: [], discountAmount: 0, error: null })
    expect((await run('APA')).error?.code).toBe('PROMO_NOT_FOUND')
  })

  test('a tenant from before DR-34 keeps its promos', async () => {
    await fnb.tenant.update({ plan: null, moduleOverrides: null })
    expect(discountOf(await counterQuote())).toEqual([200, 10000])
  })
})

describe('Goods Receipt', () => {
  test('belongs to Pembelian: menu, API and plan', () => {
    const owner = CATALOG.fnb.modules.filter((m) => m.menus.some((x) => x.href === '/goods-receipt')).map((m) => m.key)
    expect(owner).toEqual(['purchasing'])
    expect(moduleForRequest('fnb', 'POST', '/goods-receipt/create')).toBe('purchasing')
    expect(moduleForRequest('fnb', 'GET', '/goods-receipt/get-all')).toBeNull()
    expect(effectiveModules({ businessType: 'fnb', plan: 'medium' })).not.toContain('purchasing')
    // Retail receives stock without a purchase order: unchanged.
    expect(moduleForRequest('retail', 'POST', '/goods-receipt/create')).toBe('inventory')
  })
})
