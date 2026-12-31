'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// DR-36 stage 6, BR-DEMO-001…003: a visitor asks for a demo on the website,
// confirms the email, and gets an account with a link to set the password.
jest.mock('../utils/emailService', () => ({
  ...jest.requireActual('../utils/emailService'),
  isEmailConfigured: () => true,
  sendEmail: jest.fn().mockResolvedValue()
}))
const request = require('supertest')
const app = require('../api/index')
const db = require('../db/models')
const { sendEmail } = require('../utils/emailService')

const SITE = 'https://juragankasir.com'
const run = Date.now().toString(36)
const realFetch = global.fetch
let n = 0
let captcha

const form = (over = {}) => {
  n += 1
  return {
    businessType: 'fnb',
    businessName: `Kopi ${run} ${n}`,
    fullName: 'Budi Santoso',
    email: `demo${n}-${run}@test.com`,
    phone: `0812${String(Date.now()).slice(-5)}${String(n).padStart(3, '0')}`,
    consent: 'yes',
    captcha: 'token-dari-browser',
    ...over
  }
}
// A new address per call: the per-address limit has its own test.
const ip = () => `10.${n % 250}.${Math.floor(Math.random() * 250)}.7`
const post = (path, body, from = ip()) =>
  request(app)
    .post(`/public/demo-signups${path}`)
    .type('form')
    .set('Origin', SITE)
    .set('X-Forwarded-For', from)
    .send(body)
const mailTo = (email) =>
  sendEmail.mock.calls.map(([m]) => m).filter((m) => m.to === email)
const tokenOf = (email) => /#token=([\w-]+)/.exec(mailTo(email).at(-1).text)[1]
const signUp = async (over) => {
  const body = form(over)
  expect((await post('', body)).status).toBe(202)
  return { ...body, token: tokenOf(body.email) }
}
const limits = (over) =>
  db.platformSetting.upsert({
    section: 'demo',
    version: 1,
    value: {
      duration: '14d',
      maxActiveDemos: 10000,
      maxOutlets: 1,
      maxAccounts: 3,
      maxTransactions: 200,
      ...over
    }
  })
const rowOf = (email) => db.demoSignup.findOne({ where: { email } })

beforeEach(async () => {
  Object.assign(process.env, {
    DEMO_SIGNUP_ENABLED: 'true',
    TURNSTILE_SITE_KEY: 'site-key',
    TURNSTILE_SECRET_KEY: 'secret-key'
  })
  sendEmail.mockClear()
  captcha = jest.fn(async () => ({ json: async () => ({ success: true }) }))
  global.fetch = captcha
  await db.demoSignup.destroy({ where: {} })
  await limits()
})
afterAll(async () => {
  global.fetch = realFetch
  await db.demoSignup.destroy({ where: {} })
  await db.platformSetting.destroy({ where: {} })
  await db.sequelize.close()
})

test('sign up, confirm, set a password, log in', async () => {
  const body = await signUp()
  const row = await rowOf(body.email)
  expect(row).toMatchObject({ status: 'PENDING', tenantId: null })
  expect(row.phone).toBe(`62${body.phone.slice(1)}`)
  expect(row.tokenHash).not.toContain(body.token)
  expect(await db.user.count({ where: { email: body.email } })).toBe(0)

  const res = await post('/verify', { token: body.token })
  expect(res.status).toBe(200)
  expect(res.headers['access-control-allow-origin']).toBe('*')
  expect(res.body).toMatchObject({ status: 'READY' })
  expect(JSON.stringify(res.body)).not.toContain('"password"')

  const saved = await rowOf(body.email)
  const tenant = await db.tenant.findByPk(saved.tenantId)
  expect(saved.status).toBe('ACTIVE')
  expect(tenant).toMatchObject({
    isDemo: true,
    businessType: 'fnb',
    name: body.businessName
  })
  const days = (new Date(tenant.demoExpiresAt) - Date.now()) / 86_400_000
  expect(days).toBeGreaterThan(13.9)
  expect(days).toBeLessThanOrEqual(14)
  expect(await db.location.count({ where: { tenantId: tenant.id } })).toBe(1)
  const membership = await db.tenantMembership.findOne({
    where: { tenantId: tenant.id }
  })
  expect(membership).toMatchObject({ role: 'tenant_admin', status: 'ACTIVE' })
  const audits = await db.auditLog.findAll({ where: { tenantId: tenant.id } })
  expect(audits.map((a) => `${a.entity}.${a.action}`).sort()).toEqual([
    'membership.create',
    'tenant.create'
  ])
  expect(audits.every((a) => a.actorType === 'SYSTEM')).toBe(true)
  expect(mailTo(body.email).at(-1).text).toContain(res.body.userName)

  const link = new URL(res.body.setPasswordUrl).searchParams.get('token')
  const set = await request(app)
    .post('/auth/password-link/consume')
    .send({ token: link, newPassword: 'rahasia-budi-1' })
  expect(set.status).toBe(200)
  const login = await request(app)
    .post('/auth/login')
    .send({ userName: res.body.userName, password: 'rahasia-budi-1' })
  expect(login.status).toBe(200)

  // The email link is spent once a password exists.
  const again = await post('/verify', { token: body.token })
  expect([again.status, again.body.code]).toEqual([409, 'DEMO_EXISTS'])
})

test.each(['retail', 'laundry', 'salon', 'bakery'])(
  '%s gets a working demo too',
  async (businessType) => {
    const body = await signUp({ businessType })
    const res = await post('/verify', { token: body.token })
    expect([res.status, res.body.status]).toEqual([200, 'READY'])
  }
)

test('confirming twice before the password is set makes one demo', async () => {
  const body = await signUp()
  const [a, b] = await Promise.all([
    post('/verify', { token: body.token }),
    post('/verify', { token: body.token })
  ])
  expect([a.status, b.status]).toEqual([200, 200])
  expect(a.body.userName).toBe(b.body.userName)
  expect(await db.tenant.count({ where: { name: body.businessName } })).toBe(1)
})

test('one demo per email and per phone; the form does not tell', async () => {
  const first = await signUp()
  await post('/verify', { token: first.token })
  const sameMail = await signUp({ email: first.email })
  const samePhone = await signUp({ phone: first.phone })
  for (const { token } of [sameMail, samePhone]) {
    const res = await post('/verify', { token })
    expect([res.status, res.body.code]).toEqual([409, 'DEMO_EXISTS'])
  }
})

test('the last place goes to one of two; the other waits and gets in later', async () => {
  const used = await db.tenant.count({
    where: { isDemo: true, status: 'active' }
  })
  await limits({ maxActiveDemos: used + 1 })
  await db.platformSetting.upsert({
    section: 'email',
    version: 1,
    value: { senderName: 'Tim JK', replyTo: null, notifyTo: ['tim@test.com'] }
  })
  const [a, b] = [await signUp(), await signUp()]
  const answers = await Promise.all(
    [a, b].map(({ token }) => post('/verify', { token }))
  )
  expect(answers.map((r) => r.body.status).sort()).toEqual(['READY', 'WAITING'])
  const waiting = answers[0].body.status === 'WAITING' ? a : b
  expect(
    mailTo('tim@test.com')
      .map((m) => m.subject)
      .sort()
  ).toEqual([
    expect.stringContaining('Daftar tunggu demo'),
    expect.stringContaining('Demo baru')
  ])

  await limits()
  const later = await post('/verify', { token: waiting.token })
  expect(later.body.status).toBe('READY')
  await db.platformSetting.destroy({ where: { section: 'email' } })
})

test('a failed account creation gives the place back and can be retried', async () => {
  const body = await signUp()
  const spy = jest
    .spyOn(db.tenant, 'create')
    .mockRejectedValueOnce(new Error('db putus'))
  expect((await post('/verify', { token: body.token })).status).toBe(500)
  spy.mockRestore()
  expect((await rowOf(body.email)).status).toBe('PENDING')
  expect((await post('/verify', { token: body.token })).status).toBe(200)
})

test('refused: unknown or expired link', async () => {
  const body = await signUp()
  await db.demoSignup.update(
    { tokenExpiresAt: new Date(Date.now() - 1000) },
    { where: { email: body.email } }
  )
  for (const token of [body.token, 'ngawur', '']) {
    const res = await post('/verify', { token })
    expect([res.status, res.body.code]).toEqual([400, 'TOKEN_INVALID'])
  }
})

test('captcha is checked with the secret; a failure stores and sends nothing', async () => {
  await signUp()
  const [url, options] = captcha.mock.calls[0]
  expect(url).toContain('challenges.cloudflare.com')
  expect(options.body.get('secret')).toBe('secret-key')

  sendEmail.mockClear()
  for (const reply of [
    async () => ({ json: async () => ({ success: false }) }),
    async () => {
      throw new Error('jaringan putus')
    }
  ]) {
    global.fetch = reply
    const body = form()
    const res = await post('', body)
    expect([res.status, res.body.code]).toEqual([400, 'CAPTCHA_FAILED'])
    expect(await rowOf(body.email)).toBeNull()
  }
  expect(sendEmail).not.toHaveBeenCalled()
})

test('three mails an hour per email; the answer stays the same', async () => {
  const { email } = form()
  for (let i = 0; i < 4; i += 1)
    expect((await post('', form({ email }))).status).toBe(202)
  expect(mailTo(email)).toHaveLength(3)
})

test('ten tries an hour per address', async () => {
  const codes = []
  for (let i = 0; i < 11; i += 1)
    codes.push((await post('/verify', { token: 'x' }, '10.251.1.1')).status)
  expect(codes.slice(0, 10)).toEqual(Array(10).fill(400))
  expect(codes[10]).toBe(429)
})

test('mail server down: told so, nothing left behind', async () => {
  sendEmail.mockRejectedValueOnce(new Error('smtp'))
  const body = form()
  const res = await post('', body)
  expect([res.status, res.body.code]).toEqual([502, 'MAIL_FAILED'])
  expect(await rowOf(body.email)).toBeNull()
})

test('names cannot inject markup or mail headers', async () => {
  for (const over of [
    { businessName: '<b>x</b>' },
    { fullName: 'Budi\r\nBcc: x@y.z' },
    { phone: '12345' },
    { businessType: 'booking' },
    { consent: '' }
  ])
    expect((await post('', form(over))).status).toBe(400)
  const { email } = await signUp({ businessName: `Kopi & Teh ${run}` })
  expect(mailTo(email)[0].html).toContain('Kopi &amp; Teh')
})

test('unconfirmed sign-ups are removed after a week', async () => {
  const old = await signUp()
  await db.sequelize.query(
    `UPDATE demo_signup SET "createdAt" = now() - interval '8 days' WHERE email = :email`,
    { replacements: { email: old.email } }
  )
  await signUp()
  expect(await rowOf(old.email)).toBeNull()
})

test('English visitors get English mail and the English page', async () => {
  const body = await signUp({ lang: 'en' })
  expect(mailTo(body.email)[0]).toMatchObject({
    subject: 'Confirm your Juragan Kasir demo',
    text: expect.stringContaining(`${SITE}/en/sign-up/#token=`)
  })
})

test.each([
  'DEMO_SIGNUP_ENABLED',
  'TURNSTILE_SECRET_KEY',
  'TURNSTILE_SITE_KEY'
])('closed without %s', async (key) => {
  const site = () => request(app).get('/public/site-settings')
  expect((await site()).body.demoSignup).toEqual({
    open: true,
    captchaSiteKey: 'site-key'
  })
  delete process.env[key]
  expect((await site()).body.demoSignup).toEqual({
    open: false,
    captchaSiteKey: null
  })
  for (const res of [
    await post('', form()),
    await post('/verify', { token: 'x' })
  ])
    expect([res.status, res.body.code]).toEqual([503, 'SIGNUP_CLOSED'])
})
