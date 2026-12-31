'use strict'

// Platform settings edited in the Console (groundwork for DR-36 stage 6).
// SMTP credentials are not here: they stay in the server environment, and the
// Console only learns whether they are set.
const { z } = require('zod')
const db = require('../../db/models')
const { PLANS } = require('../../utils/moduleCatalog')
const { DEMO_DURATIONS } = require('../../utils/demoExpiry')

const emptyToNull = (value) =>
  typeof value === 'string' && value.trim() === '' ? null : value
const orNull = (schema) => z.preprocess(emptyToNull, schema.nullable())
const email = z.string().trim().toLowerCase().email().max(100)
// One line only: the sender name ends up in a mail header.
const line = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^[^\r\n]*$/, 'must be a single line')

const price = z.number().int().min(0).max(1_000_000_000).nullable()

// What each price card on the website says (juragankasir.com/harga/), one card
// per plan. These are the texts the page already had.
const CARDS = {
  small: {
    name: 'Starter',
    badge: null,
    tagline: 'Mulai rapi',
    description: 'Untuk 1 outlet kecil yang mau berhenti nyatat di buku.',
    features: [
      'Kasir (POS) + struk thermal',
      'Tunai, QRIS, e-wallet, kartu',
      'Stok & resep per porsi',
      'Buka/tutup register + laporan X/Z',
      'Laporan harian'
    ]
  },
  medium: {
    name: 'Bisnis',
    badge: 'Paling lengkap',
    tagline: 'Satu outlet, semua jalan',
    description:
      'Untuk outlet dengan dine-in, dapur sibuk, dan pembukuan rapi.',
    features: [
      'Semua di Starter',
      'QR order meja + layar dapur (KDS)',
      'Meja, reservasi, dan antrean',
      'Pembelian, supplier, dan utang',
      'Jurnal otomatis, laba rugi, neraca',
      'Member, poin, dan promo'
    ]
  },
  full: {
    name: 'Multi-cabang',
    badge: null,
    tagline: 'Banyak cabang, satu kendali',
    description:
      'Untuk usaha dengan 2 outlet atau lebih, gudang, atau dapur pusat.',
    features: [
      'Semua di Bisnis',
      'Harga per toko',
      'Transfer stok antar lokasi',
      'Produksi & pengiriman dapur pusat',
      'Dashboard gabungan',
      'Hak akses per toko + audit log'
    ]
  }
}
// The defaults also complete a row saved before the cards existed.
const planCard = (card) =>
  z.strictObject({
    name: line(30).min(1).default(card.name),
    badge: orNull(line(30)).default(card.badge),
    tagline: line(60).min(1).default(card.tagline),
    description: line(200).default(card.description),
    monthly: price,
    yearly: price,
    features: z.array(line(80).min(1)).max(12).default(card.features)
  })
const count = (max) => z.number().int().min(1).max(max)

const whatsapp = z
  .string()
  .transform((value) => value.replace(/[\s()+.-]/g, '').replace(/^0/, '62'))
  .pipe(
    z.string().regex(/^62\d{8,13}$/, 'must be an Indonesian number, e.g. 0812…')
  )

const SCHEMAS = {
  // A null price reads "Hubungi kami" on the website.
  pricing: z
    .strictObject({
      published: z.boolean(),
      plans: z.strictObject(
        Object.fromEntries(PLANS.map((key) => [key, planCard(CARDS[key])]))
      )
    })
    .refine(
      (v) =>
        !v.published ||
        Object.values(v.plans).some(
          (p) => p.monthly !== null || p.yearly !== null
        ),
      {
        message: 'at least one price is required before publishing',
        path: ['published']
      }
    ),
  contact: z.strictObject({
    whatsapp: orNull(whatsapp),
    email: orNull(email),
    hours: orNull(line(100))
  }),
  email: z.strictObject({
    senderName: line(60).min(1),
    replyTo: orNull(email),
    notifyTo: z.array(email).max(5)
  }),
  // BR-DEMO-002.
  demo: z.strictObject({
    duration: z.enum(Object.keys(DEMO_DURATIONS)),
    maxActiveDemos: count(10_000),
    maxOutlets: count(50),
    maxAccounts: count(100),
    maxTransactions: count(100_000)
  })
}

const DEFAULTS = {
  pricing: {
    published: false,
    plans: Object.fromEntries(
      PLANS.map((key) => [key, { ...CARDS[key], monthly: null, yearly: null }])
    )
  },
  contact: { whatsapp: null, email: null, hours: null },
  email: { senderName: 'Juragan Kasir', replyTo: null, notifyTo: [] },
  demo: {
    duration: '14d',
    maxActiveDemos: 50,
    maxOutlets: 1,
    maxAccounts: 3,
    maxTransactions: 200
  }
}

const SECTIONS = Object.freeze(Object.keys(SCHEMAS))

const view = (section, row) => ({
  value: row ? SCHEMAS[section].parse(row.value) : DEFAULTS[section],
  version: row?.version ?? 0,
  updatedAt: row?.version ? row.updatedAt : null,
  updatedBy: row?.updatedBy ?? null
})

async function readSettings(transaction) {
  const rows = await db.platformSetting.findAll({ transaction })
  return Object.fromEntries(
    SECTIONS.map((section) => [
      section,
      view(
        section,
        rows.find((row) => row.section === section)
      )
    ])
  )
}

// What the website may see. The cards always; the prices once published. E-mail identity and demo limits stay internal.
async function publicSettings() {
  const { pricing, contact } = await readSettings()
  return {
    pricing: {
      currency: 'IDR',
      per: 'outlet',
      plans: PLANS.map((key) => ({
        key,
        ...pricing.value.plans[key],
        ...(pricing.value.published ? {} : { monthly: null, yearly: null })
      }))
    },
    contact: contact.value
  }
}

module.exports = {
  whatsapp,
  SCHEMAS,
  DEFAULTS,
  SECTIONS,
  view,
  readSettings,
  publicSettings
}
