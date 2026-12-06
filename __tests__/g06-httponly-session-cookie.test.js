process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')
const { getSocketToken } = require('../api/service/socket')

// G-06 (T-2): the session credential is also issued as an HttpOnly cookie so
// a page script can never read it. Bearer stays accepted and wins over the
// cookie; a cookie-authenticated write must come from an allowed origin.

let seq = 0
const unique = (p) => `${p}_${Date.now()}_${++seq}`
const PASSWORD = 'Rahasia123!'
const ALLOWED_ORIGIN = 'https://bisa-nota-demo.vercel.app'
const createdIds = []
let store

const makeUser = async () => {
  const user = await db.user.create({
    userName: unique('g06'),
    email: `${unique('g06mail')}@test.com`,
    password: PASSWORD,
    userType: 'user',
    roleType: 'kasir',
    status: 'active',
    store: store.id
  })
  createdIds.push(user.id)
  return user
}

const login = (userName, rememberMe) =>
  request(app).post('/auth/login').send({ userName, password: PASSWORD, ...(rememberMe ? { rememberMe: true } : {}) })

const sessionCookieOf = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('token='))
const cookiePair = (setCookie) => setCookie.split(';')[0]

const withEnv = async (vars, fn) => {
  const saved = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v == null) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: unique('G06_STORE'), status: 'active' }))
})

afterAll(async () => {
  await db.authorizationContextSession.destroy({ where: { userId: createdIds } })
  await db.auditLog.destroy({ where: { entity: 'AUTH', userId: createdIds }, force: true, __auditMaintenance: true })
  await db.user.destroy({ where: { id: createdIds }, force: true })
  await db.location.destroy({ where: { id: store.id }, force: true })
})

describe('G-06 login issues the credential as an HttpOnly cookie', () => {
  test('HttpOnly, SameSite=Lax, path /, a session cookie by default; body keeps token + expiresAt', async () => {
    const user = await makeUser()
    const res = await login(user.userName)
    expect(res.status).toBe(200)
    const cookie = sessionCookieOf(res)
    expect(cookie).toBeDefined()
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Lax/i)
    expect(cookie).toMatch(/Path=\//)
    expect(cookie).not.toMatch(/Expires=/i)
    expect(cookiePair(cookie)).toBe(`token=${res.body.token}`)
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now())
  })

  test('remember me keeps the cookie until the credential expires', async () => {
    const user = await makeUser()
    const res = await login(user.userName, true)
    const cookie = sessionCookieOf(res)
    const expires = new Date(cookie.match(/Expires=([^;]+)/i)[1]).getTime()
    expect(Math.abs(expires - new Date(res.body.expiresAt).getTime())).toBeLessThan(1000)
  })

  test('SESSION_COOKIE_SAMESITE=none (cross-site deployments) forces Secure', async () => {
    await withEnv({ SESSION_COOKIE_SAMESITE: 'none' }, async () => {
      const user = await makeUser()
      const cookie = sessionCookieOf(await login(user.userName))
      expect(cookie).toMatch(/SameSite=None/i)
      expect(cookie).toMatch(/Secure/i)
    })
  })
})

describe('G-06 cookie authentication and its CSRF guard', () => {
  test('the cookie alone authenticates a read', async () => {
    const user = await makeUser()
    const cookie = cookiePair(sessionCookieOf(await login(user.userName)))
    const res = await request(app).get('/auth/context').set('Cookie', cookie)
    expect([200, 409]).toContain(res.status) // 409 = no tenant selected yet: authenticated
  })

  test('a cookie-authenticated write without an Origin, or from a foreign one, is refused', async () => {
    const user = await makeUser()
    const cookie = cookiePair(sessionCookieOf(await login(user.userName)))
    const noOrigin = await request(app).post('/auth/logout').set('Cookie', cookie)
    expect(noOrigin.status).toBe(403)
    expect(noOrigin.body.code).toBe('CSRF_ORIGIN_REJECTED')
    const foreign = await request(app)
      .post('/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example.com')
    expect(foreign.status).toBe(403)
    expect(foreign.body.code).toBe('CSRF_ORIGIN_REJECTED')
  })

  test('from an allowed front end the write goes through, and logout clears the cookie', async () => {
    const user = await makeUser()
    const cookie = cookiePair(sessionCookieOf(await login(user.userName)))
    const res = await request(app).post('/auth/logout').set('Cookie', cookie).set('Origin', ALLOWED_ORIGIN)
    expect(res.status).toBe(200)
    const cleared = sessionCookieOf(res)
    expect(cleared).toMatch(/^token=;/)
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/i)
    expect(cleared).toMatch(/HttpOnly/i)
    expect(cleared).toMatch(/SameSite=Lax/i)
    // The session is revoked: the old cookie no longer authenticates.
    const after = await request(app).get('/auth/context').set('Cookie', cookie)
    expect(after.status).toBe(401)
  })

  test('a Bearer request needs no Origin and wins over a stale cookie', async () => {
    const user = await makeUser()
    const { token } = (await login(user.userName)).body
    const res = await request(app)
      .get('/auth/context')
      .set('Authorization', `Bearer ${token}`)
      .set('Cookie', 'token=not-a-valid-token')
    expect([200, 409]).toContain(res.status)
    const write = await request(app).post('/auth/logout').set('Authorization', `Bearer ${token}`)
    expect(write.status).toBe(200)
  })
})

describe('G-06 socket handshake', () => {
  test('reads the session cookie when no auth token, query or header is given', () => {
    expect(getSocketToken({ handshake: { headers: { cookie: 'a=1; token=abc.def.ghi; b=2' } } })).toBe('abc.def.ghi')
    expect(getSocketToken({ handshake: { auth: { token: 'explicit' }, headers: { cookie: 'token=c' } } })).toBe('explicit')
    expect(getSocketToken({ handshake: { headers: {} } })).toBeNull()
  })
})
