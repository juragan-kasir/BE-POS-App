'use strict'

// Demo sign-up from the website (DR-36 stage 6, BR-DEMO-001…003).
//   1. requestSignup: captcha, then an email with a link. The answer is the
//      same whatever we know about the email, so it cannot be probed.
//   2. verifySignup: the link was opened and confirmed. One demo per email and
//      phone; a place under the Console limit, or the waiting list. The owner
//      then sets a password with a one-time link; no password is ever mailed.
const crypto = require('crypto')
const { Op } = require('sequelize')
const { z } = require('zod')
const db = require('../../db/models')
const { APP_NAME, appUrlFor } = require('../../utils/appUrl')
const { isEmailConfigured, sendEmail } = require('../../utils/emailService')
const { provision } = require('./tenantProvisioningService')
const { CATALOG, DEFAULT_PLAN } = require('../../utils/moduleCatalog')
const { hashToken, issueLink } = require('./passwordLink')
const {
  offeredModules,
  readSettings,
  signupSection,
  whatsapp
} = require('./platformSettings')

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const TOKEN_TTL_MS = DAY_MS
// A place may come free later: the same link keeps working for a month.
const WAITING_TTL_MS = 30 * DAY_MS
const KEEP_UNVERIFIED_MS = 7 * DAY_MS
// The limiter in the route counts per process; these hold across all of them.
const MAX_MAILS_PER_EMAIL = 3
const MAX_SIGNUPS_PER_HOUR = 100
const HOLDING = ['WAITING', 'APPROVED', 'ACTIVE']
const LOCK = 'demo-signup'
const SYSTEM_ACTOR = { system: true, name: 'website-demo' }
const CAPTCHA_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const PAGES = {
  id: 'https://juragankasir.com/daftar/',
  en: 'https://juragankasir.com/en/sign-up/'
}

const line = (max) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\r\n<>]*$/)

const BUSINESS_TYPES = ['fnb', 'retail', 'laundry', 'salon', 'bakery']

// The menus a visitor can choose from: the plan catalogue, minus what the
// Console hides from the form.
const shownModules = (settings, type) => {
  const choices = settings[signupSection(type)].value.modules
  return offeredModules(type)
    .filter(({ key }) => choices[key] !== 'hidden')
    .map((module) => ({
      ...module,
      suggested: choices[module.key] === 'picked'
    }))
}
const menuChoices = (settings) =>
  Object.fromEntries(
    BUSINESS_TYPES.map((type) => [
      type,
      {
        core: CATALOG[type].core.map((menu) => menu.label),
        modules: shownModules(settings, type).map(
          ({ key, label, menus, suggested }) => ({
            key,
            label,
            menus: menus.map((menu) => menu.label),
            suggested
          })
        )
      }
    ])
  )

const signupSchema = z
  .object({
    businessType: z.enum(BUSINESS_TYPES),
    businessName: line(100),
    fullName: line(100),
    email: z.string().trim().toLowerCase().email().max(100),
    phone: whatsapp,
    consent: z.literal('yes'),
    lang: z.enum(['id', 'en']).default('id'),
    // "a,b,c"; empty = only the core menus; absent = the ticked ones.
    modules: z
      .string()
      .max(1000)
      .transform((text) => [...new Set(text.split(',').filter(Boolean))])
      .optional(),
    captcha: z.string().min(1).max(4096)
  })
  .superRefine((value, ctx) => {
    const known = new Set(offeredModules(value.businessType).map((m) => m.key))
    for (const key of value.modules ?? [])
      if (!known.has(key))
        ctx.addIssue({
          code: 'custom',
          path: ['modules'],
          message: `unknown module "${key}"`
        })
  })

const fail = (status, code, message) =>
  Object.assign(new Error(message), {
    status,
    body: { success: false, code, message }
  })

// Off unless switched on AND everything it needs is there.
const isOpen = () =>
  process.env.DEMO_SIGNUP_ENABLED === 'true' &&
  !!process.env.TURNSTILE_SECRET_KEY &&
  !!process.env.TURNSTILE_SITE_KEY &&
  isEmailConfigured()

const publicState = async () =>
  isOpen()
    ? {
        open: true,
        captchaSiteKey: process.env.TURNSTILE_SITE_KEY,
        menus: menuChoices(await readSettings())
      }
    : { open: false, captchaSiteKey: null, menus: null }

// A page opened before a module was hidden may still send it: left out, so the
// visitor is not stopped by a menu they cannot see any more.
async function pickedModules({ businessType, modules }) {
  const shown = shownModules(await readSettings(), businessType)
  return shown
    .filter(({ key, suggested }) =>
      modules ? modules.includes(key) : suggested
    )
    .map(({ key }) => key)
}

async function captchaPassed(response, ip) {
  try {
    const res = await fetch(CAPTCHA_URL, {
      method: 'POST',
      body: new URLSearchParams({
        secret: process.env.TURNSTILE_SECRET_KEY,
        response,
        ...(ip ? { remoteip: ip } : {})
      }),
      signal: AbortSignal.timeout(8000)
    })
    return (await res.json()).success === true
  } catch (err) {
    console.error('[demo-signup] captcha check failed:', err.message)
    return false
  }
}

const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]
  )

async function mail(to, subject, lines, link) {
  const { value } = (await readSettings()).email
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#111">',
    ...lines.map((text) => `<p>${escapeHtml(text)}</p>`),
    link
      ? `<p style="margin:24px 0"><a href="${escapeHtml(link.url)}" style="background:#137A3A;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;display:inline-block">${escapeHtml(link.label)}</a></p>`
      : '',
    '</div>'
  ].join('')
  await sendEmail({
    to,
    subject,
    html,
    text: [...lines, ...(link ? [link.url] : [])].join('\n\n'),
    fromName: value.senderName,
    replyTo: value.replyTo
  })
}

// Mail that must not undo a finished step.
const mailQuietly = (...args) =>
  mail(...args).catch((err) =>
    console.error('[demo-signup] mail failed:', err.message)
  )

async function requestSignup({ input, ip }) {
  if (!isOpen())
    throw fail(503, 'SIGNUP_CLOSED', 'Pendaftaran demo belum dibuka.')
  if (!(await captchaPassed(input.captcha, ip)))
    throw fail(
      400,
      'CAPTCHA_FAILED',
      'Pemeriksaan keamanan gagal. Coba sekali lagi.'
    )

  // Personal data of people who never confirmed is not kept.
  await db.demoSignup.destroy({
    where: {
      status: 'PENDING',
      createdAt: { [Op.lt]: new Date(Date.now() - KEEP_UNVERIFIED_MS) }
    }
  })

  const modules = await pickedModules(input)
  const token = crypto.randomBytes(32).toString('base64url')
  const row = await db.sequelize.transaction(async (transaction) => {
    await lock(transaction)
    const lastHour = { [Op.gt]: new Date(Date.now() - HOUR_MS) }
    const [all, same] = await Promise.all([
      db.demoSignup.count({ where: { createdAt: lastHour }, transaction }),
      db.demoSignup.count({
        where: { createdAt: lastHour, email: input.email },
        transaction
      })
    ])
    if (all >= MAX_SIGNUPS_PER_HOUR)
      throw fail(
        429,
        'RATE_LIMITED',
        'Pendaftaran sedang ramai. Coba lagi satu jam lagi.'
      )
    if (same >= MAX_MAILS_PER_EMAIL) return null
    const { businessType, businessName, fullName, email, phone, lang } = input
    return db.demoSignup.create(
      {
        businessType,
        businessName,
        fullName,
        email,
        phone,
        modules,
        lang,
        tokenHash: hashToken(token),
        tokenExpiresAt: new Date(Date.now() + TOKEN_TTL_MS)
      },
      { transaction }
    )
  })
  if (!row) return

  // After '#': the token stays out of the website's and any proxy's logs.
  const url = `${PAGES[row.lang]}#token=${token}`
  try {
    await (row.lang === 'en'
      ? mail(
          row.email,
          'Confirm your Juragan Kasir demo',
          [
            `Hello ${row.fullName},`,
            `Confirm this email to create the demo for ${row.businessName}. The link works for 24 hours.`,
            'If you did not ask for this, ignore this email.'
          ],
          { url, label: 'Confirm email' }
        )
      : mail(
          row.email,
          'Konfirmasi demo Juragan Kasir',
          [
            `Halo ${row.fullName},`,
            `Konfirmasi email ini untuk membuat demo ${row.businessName}. Link berlaku 24 jam.`,
            'Kalau kamu tidak mendaftar, abaikan email ini.'
          ],
          { url, label: 'Konfirmasi email' }
        ))
  } catch (err) {
    console.error('[demo-signup] mail failed:', err.message)
    await row.destroy()
    throw fail(502, 'MAIL_FAILED', 'Email gagal dikirim. Coba lagi sebentar.')
  }
}

// One at a time, so two people cannot take the last place.
const lock = (transaction) =>
  db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', {
    replacements: { key: LOCK },
    transaction
  })

const activeDemos = async (transaction) => {
  const [demos, approved] = await Promise.all([
    db.tenant.count({
      where: {
        isDemo: true,
        status: 'active',
        demoExpiresAt: { [Op.or]: [null, { [Op.gt]: new Date() }] }
      },
      transaction
    }),
    db.demoSignup.count({
      where: { status: 'APPROVED', tenantId: null },
      transaction
    })
  ])
  return demos + approved
}

const exists = () =>
  fail(
    409,
    'DEMO_EXISTS',
    'Email atau nomor ini sudah punya demo. Masuk lewat aplikasinya, atau hubungi kami.'
  )

// Decides the row's place. Returns the row, plus whether it just joined the queue.
const claim = (token, demo) =>
  db.sequelize.transaction(async (transaction) => {
    await lock(transaction)
    const row = await db.demoSignup.findOne({
      where: {
        tokenHash: hashToken(token),
        tokenExpiresAt: { [Op.gt]: new Date() }
      },
      transaction
    })
    if (!row)
      throw fail(
        400,
        'TOKEN_INVALID',
        'Link sudah tidak berlaku. Isi form daftar sekali lagi.'
      )
    if (row.status === 'APPROVED' || row.status === 'ACTIVE') return { row }

    const holder = await db.demoSignup.findOne({
      where: {
        id: { [Op.ne]: row.id },
        status: HOLDING,
        [Op.or]: [{ email: row.email }, { phone: row.phone }]
      },
      transaction
    })
    const account = await db.user.findOne({
      where: { email: row.email },
      attributes: ['id'],
      paranoid: false,
      transaction
    })
    if (holder || account) throw exists()

    if ((await activeDemos(transaction)) >= demo.maxActiveDemos) {
      const joined = row.status === 'PENDING'
      if (joined)
        await row.update(
          {
            status: 'WAITING',
            tokenExpiresAt: new Date(Date.now() + WAITING_TTL_MS)
          },
          { transaction }
        )
      return { row, joined }
    }
    await row.update({ status: 'APPROVED' }, { transaction })
    return { row }
  })

const userNameOf = (row) => {
  const slug = row.businessName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 24)
    .replace(/^-+|-+$/g, '')
  return ['demo', slug, row.id].filter(Boolean).join('-')
}

// Safe to repeat: an earlier try that was interrupted is picked up by its key.
async function provisionFor(row, demo, req) {
  const idempotencyKey = `demo-signup:${row.id}`
  const done = await db.provisioningIdempotency.findOne({
    where: { idempotencyKey }
  })
  if (done) return { tenantId: done.tenantId, ownerId: done.ownerId }
  const name = userNameOf(row)
  const { body } = await provision({
    req,
    actor: SYSTEM_ACTOR,
    idempotencyKey,
    input: {
      businessType: row.businessType,
      tenant: {
        code: name,
        name: row.businessName,
        phone: row.phone,
        isDemo: true,
        demoDuration: demo.duration,
        ...(row.modules
          ? {
              plan: DEFAULT_PLAN,
              moduleOverrides: Object.fromEntries(
                offeredModules(row.businessType).map(({ key }) => [
                  key,
                  row.modules.includes(key)
                ])
              )
            }
          : {})
      },
      outlet: {
        name: row.businessName,
        timezone: 'Asia/Jakarta',
        openTime: '08:00',
        closeTime: '21:00',
        ...(row.businessType === 'laundry'
          ? { laundry: { serviceModel: 'full' } }
          : {}),
        ...(row.businessType === 'salon'
          ? { salon: { salonProfile: 'salon' } }
          : {})
      },
      owner: {
        fullName: row.fullName,
        userName: name,
        phone: row.phone,
        email: row.email
      }
    }
  })
  return { tenantId: body.tenant.id, ownerId: body.owner.id }
}

const tellTeam = async (row, what) => {
  const { notifyTo } = (await readSettings()).email.value
  if (notifyTo.length)
    await mailQuietly(notifyTo.join(', '), `${what}: ${row.businessName}`, [
      `${row.businessName} (${APP_NAME[row.businessType]})`,
      `${row.fullName}, ${row.email}, ${row.phone}`
    ])
}

async function verifySignup({ token, req }) {
  if (!isOpen())
    throw fail(503, 'SIGNUP_CLOSED', 'Pendaftaran demo belum dibuka.')
  const demo = (await readSettings()).demo.value
  const { row, joined } = await claim(token, demo)
  if (row.status === 'WAITING') {
    if (joined) await tellTeam(row, 'Daftar tunggu demo')
    return { status: 'WAITING' }
  }

  let made
  try {
    made = await provisionFor(row, demo, req)
  } catch (err) {
    // Give the place back; the link can be used again.
    // Not when a parallel click already finished it.
    await db.demoSignup.update(
      { status: 'PENDING' },
      { where: { id: row.id, status: 'APPROVED' } }
    )
    if (err?.body?.code === 'EMAIL_TAKEN') throw exists()
    throw err
  }

  const result = await db.sequelize.transaction(async (transaction) => {
    const user = await db.user.findByPk(made.ownerId, {
      transaction,
      lock: transaction.LOCK.UPDATE
    })
    const tenant = await db.tenant.findByPk(made.tenantId, { transaction })
    // The password was set already, or the demo is gone.
    if (!user || !tenant || !user.mustChangePassword) throw exists()
    const first = row.status !== 'ACTIVE'
    await row.update({ status: 'ACTIVE', tenantId: tenant.id }, { transaction })
    const link = await issueLink(db, {
      userId: user.id,
      tenant,
      createdBy: null,
      transaction
    })
    return { first, link, user, tenant }
  })
  const { first, link, user, tenant } = result
  const appUrl = appUrlFor(tenant.businessType)
  if (first) {
    const label = APP_NAME[tenant.businessType]
    await Promise.all([
      row.lang === 'en'
        ? mailQuietly(
            row.email,
            'Your Juragan Kasir demo is ready',
            [
              `Your username for ${label}: ${user.userName}`,
              'Sign in with the password you set yourself.'
            ],
            { url: appUrl, label: `Open ${label}` }
          )
        : mailQuietly(
            row.email,
            'Demo Juragan Kasir kamu sudah jadi',
            [
              `Username kamu untuk ${label}: ${user.userName}`,
              'Masuk dengan password yang kamu buat sendiri.'
            ],
            { url: appUrl, label: `Buka ${label}` }
          ),
      tellTeam(row, 'Demo baru')
    ])
  }
  return {
    status: 'READY',
    userName: user.userName,
    setPasswordUrl: link.url,
    appUrl,
    demoExpiresAt: tenant.demoExpiresAt
  }
}

module.exports = { signupSchema, publicState, requestSignup, verifySignup }
