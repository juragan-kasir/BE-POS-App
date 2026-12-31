'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// DR-36 stage 6 groundwork: plan prices, contact, e-mail identity and demo
// limits are set in the Console; the website reads only the public part.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const REASON = 'Setelan awal dari owner'
const SITE = 'https://juragankasir.com'
const smtpHost = process.env.SMTP_HOST
let user
let token

const plan = (monthly, yearly = null) => ({ monthly, yearly })
const pricing = (over = {}) => ({
  published: true,
  plans: { small: plan(99000, 990000), medium: plan(199000), full: plan(null) },
  ...over
})
const get = () =>
  request(app).get('/platform/settings').set('Authorization', `Bearer ${token}`)
const put = (section, value, version = 0, reason = REASON) =>
  request(app)
    .put(`/platform/settings/${section}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ value, version, reason })
const site = () => request(app).get('/public/site-settings')
const audits = () =>
  db.auditLog.findAll({
    where: { userId: user.id, action: 'update_setting' },
    order: [['id', 'ASC']]
  })

beforeAll(async () => {
  const name = `pset_${Date.now().toString(36)}`
  user = await db.user.create({
    userName: name,
    email: `${name}@test.com`,
    roleType: 'super_admin',
    userType: 'admin',
    store: null,
    status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: name, roleType: 'super_admin', store: null },
    JWT_SECRET
  )
})
beforeEach(() => db.platformSetting.destroy({ where: {} }))
afterEach(() => {
  if (smtpHost === undefined) delete process.env.SMTP_HOST
  else process.env.SMTP_HOST = smtpHost
})
afterAll(async () => {
  await db.platformSetting?.destroy({ where: {} })
  await db.auditLog.destroy({
    where: { userId: user.id },
    force: true,
    __auditMaintenance: true
  })
  await db.authorizationContextSession.destroy({ where: { userId: user.id } })
  await db.user.destroy({ where: { id: user.id }, force: true })
  await db.sequelize.close()
})

test('defaults: nothing published, demo limits of BR-DEMO-002', async () => {
  delete process.env.SMTP_HOST
  const res = await get()
  expect(res.status).toBe(200)
  expect(res.body.sections.pricing).toMatchObject({
    version: 0,
    value: { published: false }
  })
  expect(res.body.sections.demo.value).toEqual({
    duration: '14d',
    maxActiveDemos: 50,
    maxOutlets: 1,
    maxAccounts: 3,
    maxTransactions: 200
  })
  expect(res.body.smtpConfigured).toBe(false)
  expect((await site()).body).toEqual({
    pricing: null,
    contact: { whatsapp: null, email: null, hours: null },
    demoSignup: { open: false, captchaSiteKey: null, menus: null }
  })
})

test('a saved price reaches the website, is audited and shows in the history', async () => {
  const res = await put('pricing', pricing())
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({
    version: 1,
    value: pricing(),
    updatedBy: user.userName
  })
  const settings = (await get()).body
  expect(settings.sections.pricing).toMatchObject({
    version: 1,
    updatedBy: user.userName
  })
  // The Console audit page only lists rows with a tenant, so settings bring their own.
  expect(settings.history[0]).toMatchObject({
    section: 'pricing',
    actor: user.userName,
    reason: REASON
  })
  expect((await site()).body.pricing).toEqual({
    currency: 'IDR',
    per: 'outlet',
    plans: [
      { key: 'small', label: 'Kecil', monthly: 99000, yearly: 990000 },
      { key: 'medium', label: 'Menengah', monthly: 199000, yearly: null },
      { key: 'full', label: 'Lengkap', monthly: null, yearly: null }
    ]
  })
  const row = (await audits()).at(-1)
  expect(row).toMatchObject({
    reason: REASON,
    entity: 'platform_setting',
    source: 'platform-console'
  })
  expect(row.newValues).toMatchObject({
    section: 'pricing',
    value: { plans: { small: { monthly: 99000 } } }
  })
})

test('an unpublished price never leaves the Console', async () => {
  await put('pricing', pricing({ published: false }))
  expect((await site()).body.pricing).toBeNull()
})

test('contact: WhatsApp is stored as 62…, e-mail settings stay private', async () => {
  const contact = await put('contact', {
    whatsapp: '0812-3456-7890',
    email: 'Halo@Contoh.test',
    hours: '09.00–17.00 WIB'
  })
  expect(contact.status).toBe(200)
  const email = await put('email', {
    senderName: 'Juragan Kasir',
    replyTo: 'balas@contoh.test',
    notifyTo: ['tim@contoh.test']
  })
  expect(email.status).toBe(200)
  const res = await site()
  expect(res.body.contact).toEqual({
    whatsapp: '6281234567890',
    email: 'halo@contoh.test',
    hours: '09.00–17.00 WIB'
  })
  expect(JSON.stringify(res.body)).not.toMatch(
    /balas@|tim@|notifyTo|maxActiveDemos/
  )
})

test('a stale form does not overwrite a newer save', async () => {
  await put('pricing', pricing())
  const stale = await put('pricing', pricing({ published: false }), 0)
  expect(stale.status).toBe(409)
  expect(stale.body.code).toBe('SETTINGS_CHANGED')
  expect((await get()).body.sections.pricing.value.published).toBe(true)
})

test('two first saves at once: one wins, the other gets 409', async () => {
  const both = await Promise.all([
    put('pricing', pricing()),
    put('pricing', pricing({ published: false }))
  ])
  expect(both.map((r) => r.status).sort()).toEqual([200, 409])
})

test('saving the same value changes and audits nothing', async () => {
  await put('pricing', pricing())
  const before = (await audits()).length
  const again = await put('pricing', pricing(), 1)
  expect(again.status).toBe(200)
  expect(again.body.version).toBe(1)
  expect(await audits()).toHaveLength(before)
})

test.each([
  [
    'negative price',
    'pricing',
    pricing({ plans: { small: plan(-1), medium: plan(1), full: plan(1) } })
  ],
  [
    'fraction of a rupiah',
    'pricing',
    pricing({ plans: { small: plan(1.5), medium: plan(1), full: plan(1) } })
  ],
  [
    'published without any price',
    'pricing',
    pricing({
      plans: { small: plan(null), medium: plan(null), full: plan(null) }
    })
  ],
  ['missing plan', 'pricing', { published: false, plans: { small: plan(1) } }],
  [
    'bad WhatsApp number',
    'contact',
    { whatsapp: '12345', email: null, hours: null }
  ],
  [
    'line break in the sender name',
    'email',
    { senderName: 'A\r\nBcc: x@y.test', replyTo: null, notifyTo: [] }
  ],
  [
    'SMTP password',
    'email',
    { senderName: 'A', replyTo: null, notifyTo: [], smtpPass: 'x' }
  ],
  [
    'zero demos',
    'demo',
    {
      duration: '14d',
      maxActiveDemos: 0,
      maxOutlets: 1,
      maxAccounts: 3,
      maxTransactions: 200
    }
  ],
  [
    'unknown demo period',
    'demo',
    {
      duration: '99d',
      maxActiveDemos: 5,
      maxOutlets: 1,
      maxAccounts: 3,
      maxTransactions: 200
    }
  ]
])('refuses %s', async (_label, section, value) => {
  const res = await put(section, value)
  expect(res.status).toBe(400)
  expect(res.body.code).toBe('VALIDATION_FAILED')
  expect(await db.platformSetting.count()).toBe(0)
})

test('reason is mandatory, unknown sections do not exist', async () => {
  expect((await put('pricing', pricing(), 0, 'x')).status).toBe(400)
  expect((await put('rahasia', {})).status).toBe(404)
  expect((await put('constructor', {})).status).toBe(404)
})

test('the website may read it from the browser, without credentials', async () => {
  const open = await site().set('Origin', SITE)
  expect(open.headers['access-control-allow-origin']).toBe('*')
  expect(open.headers['access-control-allow-credentials']).toBeUndefined()
  const closed = await get().set('Origin', SITE)
  expect(closed.headers['access-control-allow-origin']).toBeUndefined()
})
