'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// CON-1: GET /platform/apps — one source for the app links of the console.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')
const { appUrlFor, DEFAULT_APP_URL, UAT_APP_URL } = require('../utils/appUrl')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const TYPES = ['fnb', 'retail', 'laundry', 'salon', 'bakery', 'booking']
const ENV = TYPES.map((t) => `APP_URL_${t.toUpperCase()}`)
const envBefore = Object.fromEntries([...ENV, 'VERCEL'].map((k) => [k, process.env[k]]))
const users = []
let store
let platform
let owner

const tokenFor = async (roleType, storeId) => {
  const user = await db.user.create({ userName: `con1_${uniq()}`, email: `con1_${uniq()}@test.com`, roleType, userType: 'admin', store: storeId, status: 'active' })
  users.push(user.id)
  return signSessionToken({ id: user.id, userName: user.userName, roleType, store: storeId }, JWT_SECRET)
}
const get = (token) => {
  const r = request(app).get('/platform/apps')
  return token ? r.set('Authorization', `Bearer ${token}`) : r
}
const urls = (res) => Object.fromEntries(res.body.items.map((i) => [i.businessType, i.url]))

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `CON1 ${uniq()}`, status: 'active' }))
  platform = await tokenFor('super_admin', null)
  owner = await tokenFor('super_admin', store.id)
})
beforeEach(() => {
  for (const k of ENV) delete process.env[k]
  process.env.VERCEL = 'true'
})
afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await db.authorizationContextSession.destroy({ where: { userId: users } })
  await db.user.destroy({ where: { id: users }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
  await db.sequelize.close()
})

test('lists every vertical with its name and link', async () => {
  const res = await get(platform)
  expect(res.status).toBe(200)
  expect(res.body.items.map((i) => i.businessType).sort()).toEqual([...TYPES].sort())
  for (const item of res.body.items) {
    expect(Object.keys(item).sort()).toEqual(['appName', 'businessType', 'url'])
    expect(item.appName).toMatch(/^Juragan Kasir /)
  }
  expect(urls(res)).toEqual({ ...UAT_APP_URL })
})

test('a configured link wins and equals the one provisioning answers with', async () => {
  process.env.APP_URL_RETAIL = 'https://retail.example.com/login'
  const res = await get(platform)
  expect(urls(res).retail).toBe('https://retail.example.com/login')
  expect(urls(res)).toEqual(Object.fromEntries(TYPES.map((t) => [t, appUrlFor(t)])))
})

test('off Vercel no UAT link is ever returned for the paths production owns', async () => {
  delete process.env.VERCEL
  expect(urls(await get(platform))).toEqual({ ...DEFAULT_APP_URL })
})

test('an owner and an anonymous caller are refused', async () => {
  const res = await get(owner)
  expect(res.status).toBe(403)
  expect(res.body.items).toBeUndefined()
  expect((await get()).status).toBe(401)
})
