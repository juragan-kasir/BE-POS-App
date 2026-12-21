'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// F-PROMO-1 (UAT 2026-12-21): the app saves a promo for one outlet as a bare
// number (`store: 7`). Checkout applied it, but the list, the statistics, the
// apply endpoint and the QR app looked only for the array form (`[7]`), so the
// owner could neither see nor stop a promo that was cutting prices.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const DAY = 86400000
const uniq = (k) => `fpromo1_${k}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
let tenant
let mine
let other
let owner
let token
const campaigns = {}

beforeAll(async () => {
  tenant = await db.tenant.create({ code: uniq('t'), name: uniq('Tenant') })
  mine = await db.location.create({ name: uniq('A'), status: 'active', tenantId: tenant.id })
  other = await db.location.create({ name: uniq('B'), status: 'active', tenantId: tenant.id })
  owner = await db.user.create({
    userName: uniq('owner'), email: `${uniq('owner')}@test.com`, roleType: 'super_admin', userType: 'admin', status: 'active', store: mine.id
  })
  await db.tenantMembership.create({ userId: owner.id, tenantId: tenant.id, role: 'tenant_admin', status: 'ACTIVE' })
  token = await signSessionToken({ id: owner.id, roleType: 'super_admin', store: mine.id }, JWT_SECRET)

  // As the app does it: through the API, with the outlet as a number.
  const res = await as('post', '/promo/campaigns').send({
    store: mine.id, name: 'satu outlet', type: 'automatic', status: 'active',
    startDate: new Date(Date.now() - DAY).toISOString(), endDate: new Date(Date.now() + DAY).toISOString(),
    rules: [{ ruleType: 'spend_threshold', condition: { minSpend: 0 } }],
    rewards: [{ rewardType: 'discount_percentage', rewardValue: 10 }]
  })
  expect(res.status).toBe(201)
  campaigns.single = res.body.data.id
  const add = (name, store) => db.promo_campaign.create({
    name, store, tenantId: tenant.id, type: 'automatic', status: 'active',
    startDate: new Date(Date.now() - DAY), endDate: new Date(Date.now() + DAY), createdBy: owner.id
  })
  campaigns.array = (await add('daftar outlet', [mine.id, other.id])).id
  campaigns.all = (await add('semua outlet', null)).id
  campaigns.other = (await add('outlet lain', other.id)).id
  await db.promo_usage.create({ campaignId: campaigns.single, store: mine.id, discountApplied: 10000 })
})

afterAll(async () => {
  const campaignId = Object.values(campaigns)
  await db.promo_usage.destroy({ where: { campaignId }, force: true })
  await db.promo_rule.destroy({ where: { campaignId }, force: true })
  await db.promo_reward.destroy({ where: { campaignId }, force: true })
  await db.promo_campaign.destroy({ where: { id: campaignId }, force: true })
  await db.tenantMembership.destroy({ where: { userId: owner.id }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: owner.id } })
  await db.user.destroy({ where: { id: owner.id }, force: true })
  await db.location.destroy({ where: { id: [mine.id, other.id] }, force: true })
  await db.tenant.destroy({ where: { id: tenant.id }, force: true })
})

const as = (method, path) => request(app)[method](path).set({ Authorization: `Bearer ${token}` })
const names = (rows) => rows.map((r) => r.name).sort()
const VISIBLE = ['daftar outlet', 'satu outlet', 'semua outlet']

test('the owner sees it in the list', async () => {
  const res = await as('get', `/promo/campaigns?store=${mine.id}`)
  expect(names(res.body.data)).toEqual(VISIBLE)
  expect(res.body.pagination.total).toBe(3)
})

test('the statistics count it and its usage', async () => {
  const res = await as('get', `/promo/campaigns/stats?store=${mine.id}`)
  expect(res.body.data).toEqual({ totalCampaigns: 3, activeCampaigns: 3, totalUsage: 1, totalDiscountGiven: 10000 })
})

test('the diner sees it in the QR app; another outlet does not', async () => {
  const shown = async (store) => names((await request(app).get(`/promo/customer-active?store=${store}`)).body.data)
  expect(await shown(mine.id)).toEqual(VISIBLE)
  expect(await shown(other.id)).toEqual(['daftar outlet', 'outlet lain', 'semua outlet'])
})

test('the apply endpoint finds it', async () => {
  const res = await as('post', '/promo/apply').send({ store: mine.id, subtotal: 100000, cartItems: [] })
  expect(res.status).toBe(200)
  expect(JSON.stringify(res.body.data)).toContain('satu outlet')
})
