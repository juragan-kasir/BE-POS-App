'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// DR-36 stage 6 groundwork: plan prices, contact, e-mail identity and demo
// limits are set in the Console; the website reads only the public part.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { effectiveModules } = require('../utils/moduleCatalog')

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
const cardsOf = async (type) =>
  (await site()).body.pricing.types.find((t) => t.key === type).plans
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
  const { pricing: prices, ...rest } = (await site()).body
  const cards = prices.types[0]
  // The cards of the website's price page, without a price.
  expect(cards.plans.map((p) => [p.key, p.name, p.monthly, p.yearly])).toEqual([
    ['small', 'Starter', null, null],
    ['medium', 'Bisnis', null, null],
    ['full', 'Multi-cabang', null, null]
  ])
  expect(cards.plans[1]).toMatchObject({
    badge: 'Paling lengkap',
    tagline: 'Satu outlet, semua jalan'
  })
  expect(cards.plans[0].features).toContain('Laporan harian')
  // Purchasing is sold from the full plan only; accounting is not promised yet.
  const has = (text) =>
    cards.plans.map((p) => p.features.some((f) => f.includes(text)))
  expect(has('Pembelian')).toEqual([false, false, true])
  expect(has('Stok bahan')).toEqual([false, true, false])
  expect(has('Jurnal')).toEqual([false, false, false])
  expect(rest).toEqual({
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
  expect(settings.history[0].changes.length).toBeGreaterThan(0)
  for (const change of settings.history[0].changes) {
    expect(change).toEqual({ field: expect.any(String), from: change.from, to: change.to })
    expect(change.from).not.toEqual(change.to)
  }
  expect(settings.history[0]).toMatchObject({
    section: 'pricing',
    actor: user.userName,
    reason: REASON
  })
  expect((await site()).body.pricing).toMatchObject({
    currency: 'IDR',
    per: 'outlet'
  })
  expect(await cardsOf('fnb')).toMatchObject([
    { key: 'small', monthly: 99000, yearly: 990000 },
    { key: 'medium', monthly: 199000, yearly: null },
    { key: 'full', monthly: null, yearly: null }
  ])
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
  const plans = await cardsOf('fnb')
  expect(plans.flatMap((p) => [p.monthly, p.yearly])).toEqual(
    Array(6).fill(null)
  )
})

test('card texts are edited in the Console and shown on the website', async () => {
  const small = {
    ...plan(99000),
    name: 'Kecil',
    badge: ' ',
    tagline: 'Baru mulai',
    description: '',
    features: ['Kasir', 'Struk & laporan']
  }
  const value = pricing({
    published: false,
    plans: { small, medium: plan(null), full: plan(null) }
  })
  expect((await put('pricing', value)).status).toBe(200)
  const plans = await cardsOf('fnb')
  expect(plans[0]).toEqual({
    ...small,
    key: 'small',
    badge: null,
    monthly: null
  })
  // Cards that were not touched keep their text.
  expect(plans[1].name).toBe('Bisnis')
})

test('prices saved before the cards existed keep working', async () => {
  await db.platformSetting.create({
    section: 'pricing',
    version: 4,
    value: pricing()
  })
  const saved = (await get()).body.sections.pricing
  expect(saved).toMatchObject({
    version: 4,
    value: { plans: { small: { monthly: 99000, name: 'Starter' } } }
  })
  const next = await put('pricing', saved.value, 4)
  expect(next.status).toBe(200)
})

test('every business type has its own prices, version and history', async () => {
  expect((await site()).body.pricing.types.map((t) => t.key)).toEqual([
    'fnb',
    'retail',
    'laundry',
    'salon',
    'bakery'
  ])
  expect((await put('pricing', pricing())).status).toBe(200)
  const retail = pricing({
    plans: { small: plan(59000), medium: plan(89000), full: plan(null) }
  })
  // Version 0: saving F&B did not move the retail version.
  const saved = await put('pricing_retail', retail)
  expect(saved.status).toBe(200)
  expect(saved.body.version).toBe(1)
  expect((await get()).body.history[0].section).toBe('pricing_retail')
  expect((await cardsOf('retail')).map((p) => p.monthly)).toEqual([
    59000, 89000
  ])
  expect((await cardsOf('fnb'))[0].monthly).toBe(99000)
  // Laundry is not published.
  expect((await cardsOf('laundry')).every((p) => p.monthly === null)).toBe(true)
  expect((await put('pricing_hotel', retail)).status).toBe(404)
})

test('a plan that adds nothing over the medium one starts hidden', async () => {
  const { sections } = (await get()).body
  for (const type of ['fnb', 'retail', 'laundry', 'salon', 'bakery']) {
    const modules = (plan) =>
      effectiveModules({ businessType: type, plan }).join()
    const { full } =
      sections[type === 'fnb' ? 'pricing' : `pricing_${type}`].value.plans
    expect([type, full.shown]).toEqual([
      type,
      modules('full') !== modules('medium')
    ])
  }
})

test('a hidden card stays off the website and does not count as a price', async () => {
  const hidden = (monthly) => ({ ...plan(monthly), shown: false })
  const value = pricing({
    plans: { small: plan(99000), medium: hidden(199000), full: hidden(null) }
  })
  expect((await put('pricing_salon', value)).status).toBe(200)
  const plans = await cardsOf('salon')
  expect(plans.map((p) => p.key)).toEqual(['small'])
  expect(plans[0]).not.toHaveProperty('shown')
  const only = (plans) => put('pricing_bakery', pricing({ plans }))
  expect(
    (
      await only({
        small: plan(null),
        medium: plan(null),
        full: hidden(5000)
      })
    ).status
  ).toBe(400)
  expect(
    (await only({ small: hidden(1), medium: hidden(1), full: hidden(1) }))
      .status
  ).toBe(400)
})

test('the sign-up form has its own modules per business type', async () => {
  const { sections } = (await get()).body
  const { modules } = sections.signup_fnb.value
  expect(modules).toMatchObject({
    'fnb.qr': 'picked',
    'multiStore.pricing': 'optional'
  })
  // Outside the V1 scope: cannot be offered.
  expect(modules).not.toHaveProperty('purchasing')
  expect(Object.keys(sections.signup_salon.value.modules)).toContain(
    'salon.queue'
  )

  const res = await put('signup_fnb', {
    modules: { ...modules, 'fnb.qr': 'hidden', purchasing: 'picked' }
  })
  expect(res.status).toBe(200)
  expect(res.body.value.modules).toEqual({ ...modules, 'fnb.qr': 'hidden' })
  const after = (await get()).body
  expect(after.sections.signup_retail.version).toBe(0)
  expect(after.history[0].section).toBe('signup_fnb')
  const bad = await put('signup_fnb', { modules: { 'fnb.qr': 'mungkin' } }, 1)
  expect(bad.status).toBe(400)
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
  [
    'card without a name',
    'pricing',
    pricing({
      plans: {
        small: { ...plan(1), name: ' ' },
        medium: plan(1),
        full: plan(1)
      }
    })
  ],
  [
    'more than 12 benefits',
    'pricing',
    pricing({
      plans: {
        small: { ...plan(1), features: Array(13).fill('a') },
        medium: plan(1),
        full: plan(1)
      }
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
