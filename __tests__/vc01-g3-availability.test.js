'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// VC-01 G3: GET /platform/availability?tenantCode=&userName= → exactly
// { tenantCode: boolean, userName: boolean } (true = free). Codes/usernames
// are normalized the way provisioning stores them (trim, lowercase), and the
// endpoint is rate limited per platform admin.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const P = 'g3'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`

const created = { users: [], tenants: [] }
let platformToken
let rateToken
let takenCode
let takenName

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `${P}_u_${uniq()}`,
    email: `${P}_${uniq()}@test.com`,
    roleType,
    userType: 'admin',
    store,
    status: 'active'
  })
  created.users.push(user.id)
  return user
}

const tokenFor = async (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const avail = (params, token = platformToken) => {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v != null) qs.set(k, v)
  return request(app).get(`/platform/availability?${qs.toString()}`).set('Authorization', `Bearer ${token}`)
}

beforeAll(async () => {
  platformToken = await tokenFor(await mkUser('super_admin', null))
  rateToken = await tokenFor(await mkUser('super_admin', null))

  takenCode = `${P}-taken-${uniq()}`
  takenName = `${P}taken${uniq()}`
  const tenant = await db.tenant.create({ code: takenCode, name: 'G3 Taken' })
  created.tenants.push(tenant.id)
  const taken = await db.user.create({
    userName: takenName,
    email: `${P}_${uniq()}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    status: 'active'
  })
  created.users.push(taken.id)
})

afterAll(async () => {
  if (created.users.length) await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.tenants.length) await db.tenant.destroy({ where: { id: created.tenants }, force: true })
})

test('reports a free code and username as available, with the exact contract shape', async () => {
  const res = await avail({ tenantCode: `${P}-free-${uniq()}`, userName: `${P}free${uniq()}` })
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ tenantCode: true, userName: true })
})

test('reports a taken code and username as unavailable', async () => {
  const res = await avail({ tenantCode: takenCode, userName: takenName })
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ tenantCode: false, userName: false })
})

test('normalizes case and whitespace before checking (as provisioning stores them)', async () => {
  const res = await avail({ tenantCode: `  ${takenCode.toUpperCase()}  `, userName: `  ${takenName.toUpperCase()}  ` })
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ tenantCode: false, userName: false })
})

test('checks each field independently and always returns both keys', async () => {
  const onlyCode = await avail({ tenantCode: takenCode })
  expect(onlyCode.status).toBe(200)
  expect(onlyCode.body).toEqual({ tenantCode: false, userName: true })

  const onlyName = await avail({ userName: takenName })
  expect(onlyName.status).toBe(200)
  expect(onlyName.body).toEqual({ tenantCode: true, userName: false })
})

test('is rate limited per platform admin', async () => {
  let saw429 = false
  for (let i = 0; i < 100; i++) {
    const res = await avail({ tenantCode: `${P}-rl-${i}`, userName: `${P}rl${i}` }, rateToken)
    if (res.status === 429) {
      saw429 = true
      break
    }
  }
  expect(saw429).toBe(true)
})
