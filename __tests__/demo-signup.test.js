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
const { effectiveModules } = require('../utils/moduleCatalog')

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

describe('menus the visitor picks', () => {
  const modulesOf = async (email) => {
    const { tenantId } = await rowOf(email)
    return effectiveModules(await db.tenant.findByPk(tenantId))
  }
  const demoWith = async (over) => {
    const body = await signUp(over)
    expect((await post('/verify', { token: body.token })).status).toBe(200)
    return modulesOf(body.email)
  }

  test('the website lists the catalogue, without modules outside V1', async () => {
    const { menus } = (await request(app).get('/public/site-settings')).body
      .demoSignup
    expect(Object.keys(menus)).toEqual([
      'fnb',
      'retail',
      'laundry',
      'salon',
      'bakery'
    ])
    expect(menus.fnb.core).toContain('Kasir')
    const keys = menus.fnb.modules.map((m) => m.key)
    expect(keys).toContain('fnb.qr')
    expect(keys).not.toContain('purchasing')
    expect(
      menus.laundry.modules.find((m) => m.key === 'finance.budget')
    ).toEqual({
      key: 'finance.budget',
      label: 'Anggaran',
      menus: ['Anggaran'],
      suggested: false
    })
  })

  test('the demo has exactly the picked modules, above the default plan too', async () => {
    expect(
      await demoWith({
        businessType: 'laundry',
        modules: 'finance.budget,promo'
      })
    ).toEqual(['promo', 'finance.budget'])
  })

  test('nothing picked = core menus only; not sent = the default plan', async () => {
    expect(await demoWith({ modules: '' })).toEqual([])
    const plain = await demoWith()
    expect(plain).toContain('fnb.qr')
    expect(plain).not.toContain('purchasing')
  })

  describe('chosen in the Console', () => {
    const signup = (type, modules) =>
      db.platformSetting.upsert({
        section: `signup_${type}`,
        version: 1,
        value: { modules }
      })
    afterEach(() =>
      db.platformSetting.destroy({
        where: { section: ['signup_fnb', 'signup_retail'] }
      })
    )

    test('hidden ones leave the form, ticked ones start ticked, per type', async () => {
      const listed = async () =>
        (await request(app).get('/public/site-settings')).body.demoSignup.menus
      const before = await listed()
      await signup('fnb', {
        'fnb.qr': 'hidden',
        'fnb.kds': 'optional',
        'multiStore.pricing': 'picked'
      })
      const after = await listed()
      const ticked = Object.fromEntries(
        after.fnb.modules.map((m) => [m.key, m.suggested])
      )
      expect(ticked).not.toHaveProperty('fnb.qr')
      expect(ticked).toMatchObject({
        'fnb.kds': false,
        'multiStore.pricing': true,
        // Not in the saved row: as in the catalogue.
        inventory: true
      })
      expect(after.fnb.core).toEqual(before.fnb.core)
      expect(after.retail).toEqual(before.retail)
    })

    test('a hidden module never reaches the demo, sent or not', async () => {
      await signup('fnb', { 'fnb.qr': 'hidden', 'fnb.kds': 'optional' })
      expect(await demoWith({ modules: 'fnb.qr,promo' })).toEqual(['promo'])
      const plain = await demoWith()
      expect(plain).toContain('inventory')
      expect(plain).not.toContain('fnb.qr')
      expect(plain).not.toContain('fnb.kds')
    })
  })

  test.each(['purchasing', 'salon.queue', 'ngawur'])(
    'refused for F&B: %s',
    async (modules) => {
      expect((await post('', form({ modules }))).status).toBe(400)
    }
  )
})

describe('limits of one demo', () => {
  const owner = async (over) => {
    const body = await signUp(over)
    const made = await post('/verify', { token: body.token })
    const link = new URL(made.body.setPasswordUrl).searchParams.get('token')
    await request(app)
      .post('/auth/password-link/consume')
      .send({ token: link, newPassword: 'rahasia-budi-1' })
    const { tenantId } = await rowOf(body.email)
    const outlet = await db.location.findOne({ where: { tenantId } })
    return { tenantId, outlet }
  }
  const order = (store, i) =>
    db.order.create({
      store,
      orderNumber: `LIM-${run}-${store}-${i}`,
      status: 'pending',
      totalPrice: 1000
    })
  const account = (store, i) =>
    db.user.create({
      userName: `lim_${run}_${store}_${i}`,
      roleType: 'user',
      userType: 'user',
      status: 'active',
      store
    })
  const reached = { code: 'DEMO_LIMIT_REACHED' }

  test('outlets, accounts and transactions stop at the Console limits', async () => {
    const { tenantId, outlet } = await owner()
    await limits({ maxOutlets: 2, maxAccounts: 3, maxTransactions: 2 })

    const more = (name) =>
      db.location.create({ store: null, name, tenantId, businessType: 'fnb' })
    await more(`Cabang ${run}`)
    await expect(more(`Cabang tiga ${run}`)).rejects.toMatchObject(reached)

    // The owner is the first account.
    await account(outlet.id, 1)
    await account(outlet.id, 2)
    await expect(account(outlet.id, 3)).rejects.toMatchObject(reached)
    const outsider = await account(null, 4)
    await expect(outsider.update({ store: outlet.id })).rejects.toMatchObject(
      reached
    )

    const first = await order(outlet.id, 1)
    await order(outlet.id, 2)
    // Deleting a transaction does not make room.
    await first.destroy()
    await expect(order(outlet.id, 3)).rejects.toMatchObject(reached)

    // Raised in the Console: works at once.
    await limits({ maxTransactions: 3 })
    await order(outlet.id, 3)

    // A customer, no longer a demo: no limit.
    await limits({ maxTransactions: 1 })
    await db.tenant.update({ isDemo: false }, { where: { id: tenantId } })
    await order(outlet.id, 4)
  })

  test('parallel sales cannot pass the limit', async () => {
    const { outlet } = await owner()
    await limits({ maxTransactions: 3 })
    const sale = (i) =>
      db.sequelize.transaction((transaction) =>
        db.order.create(
          {
            store: outlet.id,
            orderNumber: `PAR-${run}-${outlet.id}-${i}`,
            status: 'pending',
            totalPrice: 1000
          },
          { transaction }
        )
      )
    const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map(sale))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
  })

  test('a demo made in the Console has no limits', async () => {
    await limits({ maxTransactions: 1, maxOutlets: 1, maxAccounts: 1 })
    const tenant = await db.tenant.create({
      code: `konsol-${run}`,
      name: 'Demo Konsol',
      status: 'active',
      businessType: 'fnb',
      isDemo: true
    })
    const outlet = await db.location.create({
      name: `Konsol ${run}`,
      tenantId: tenant.id,
      businessType: 'fnb'
    })
    await order(outlet.id, 1)
    await order(outlet.id, 2)
    await account(outlet.id, 1)
    await account(outlet.id, 2)
  })

  test('the app gets 409 with the reason, whatever the handler answered', async () => {
    const { bodyFor, demoLimitResponder } = require('../utils/demoLimits')
    const userContext = require('../utils/userContext')
    const express = require('express')
    const mini = express()
    mini.use((_q, _s, next) => userContext.run({}, () => next()))
    mini.use(demoLimitResponder)
    const { outlet } = await owner()
    await limits({ maxTransactions: 1 })
    await order(outlet.id, 1)
    mini.post('/sale', (_q, res) =>
      order(outlet.id, 2).catch(() => res.status(500).json({ message: 'x' }))
    )
    const res = await request(mini).post('/sale')
    expect(res.status).toBe(409)
    expect(res.body).toEqual(bodyFor({ model: 'order', max: 1 }))
    expect(res.body.message).toContain('maksimal 1 transaksi')
  })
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
  expect((await site()).body.demoSignup).toMatchObject({
    open: true,
    captchaSiteKey: 'site-key'
  })
  delete process.env[key]
  expect((await site()).body.demoSignup).toEqual({
    open: false,
    captchaSiteKey: null,
    menus: null
  })
  for (const res of [
    await post('', form()),
    await post('/verify', { token: 'x' })
  ])
    expect([res.status, res.body.code]).toEqual([503, 'SIGNUP_CLOSED'])
})
