'use strict'

// Platform settings edited in the Console (groundwork for DR-36 stage 6).
// SMTP credentials are not here: they stay in the server environment, and the
// Console only learns whether they are set.
const { z } = require('zod')
const db = require('../../db/models')
const { CATALOG, DEFAULT_PLAN, PLANS } = require('../../utils/moduleCatalog')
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

// What each price card on the website says (juragankasir.com/harga/): one set of
// cards per business type, one card per plan. The benefits only name what the
// plan has in utils/moduleCatalog.js.
const card = (name, tagline, description, features, over) => ({
  shown: true,
  name,
  badge: null,
  tagline,
  description,
  features,
  ...over
})
// The full plan of these types holds the same modules as the medium one, so
// its card starts hidden.
const SAME_AS_MEDIUM = card(
  'Multi-cabang',
  'Banyak cabang, satu kendali',
  'Untuk usaha dengan 2 outlet atau lebih.',
  ['Semua di Bisnis'],
  { shown: false }
)
const CARDS = {
  fnb: {
    small: card(
      'Starter',
      'Mulai rapi',
      'Untuk 1 outlet kecil yang mau berhenti nyatat di buku.',
      [
        'Kasir (POS) + struk thermal',
        'Tunai, QRIS, e-wallet, kartu',
        'Buka/tutup register + laporan X/Z',
        'Laporan harian'
      ]
    ),
    medium: card(
      'Bisnis',
      'Satu outlet, semua jalan',
      'Untuk outlet dengan dine-in, dapur sibuk, dan pengeluaran yang tercatat rapi.',
      [
        'Semua di Starter',
        'QR order meja + layar dapur (KDS)',
        'Meja, reservasi, dan antrean',
        'Stok bahan baku',
        'Pengeluaran & arus kas',
        'Member, poin, dan promo'
      ],
      { badge: 'Paling lengkap' }
    ),
    full: card(
      'Multi-cabang',
      'Banyak cabang, satu kendali',
      'Untuk usaha dengan 2 outlet atau lebih, gudang, atau dapur pusat.',
      [
        'Semua di Bisnis',
        'Pembelian, supplier, dan utang',
        'Harga per toko',
        'Transfer stok antar lokasi',
        'Dashboard gabungan',
        'Hak akses per toko + audit log'
      ]
    )
  },
  retail: {
    small: card(
      'Starter',
      'Toko rapi dari kasir sampai stok',
      'Untuk toko kelontong dan minimarket yang mau stoknya jelas.',
      [
        'Kasir eceran, grosir, dan timbangan',
        'Stok masuk + stok opname',
        'Buka/tutup shift + selisih kas',
        'Pengeluaran dan laporan'
      ]
    ),
    medium: card(
      'Bisnis',
      'Pelanggan balik lagi',
      'Untuk toko dengan pelanggan tetap dan promo rutin.',
      ['Semua di Starter', 'Member dan tier member', 'Promo'],
      { badge: 'Paling lengkap' }
    ),
    full: SAME_AS_MEDIUM
  },
  laundry: {
    small: card(
      'Starter',
      'Cucian nggak ketuker',
      'Untuk laundry kiloan dan satuan yang baru mau rapi.',
      [
        'Kasir kiloan dan satuan',
        'Paket waktu + papan proses',
        'Nota dan tag cucian',
        'Pengeluaran dan laba rugi'
      ]
    ),
    medium: card(
      'Bisnis',
      'Tim dan kas terkendali',
      'Untuk laundry dengan karyawan dan shift.',
      ['Semua di Starter', 'Karyawan dan rekap shift', 'Kas & bank', 'Promo'],
      { badge: 'Rekomendasi' }
    ),
    full: card(
      'Lengkap',
      'Biaya sesuai rencana',
      'Untuk laundry yang mengatur anggaran tiap bulan.',
      ['Semua di Bisnis', 'Anggaran']
    )
  },
  salon: {
    small: card(
      'Starter',
      'Antrean rapi, kasir cepat',
      'Untuk salon dan barbershop yang melayani walk-in.',
      [
        'Kasir layanan dan produk',
        'Antrean walk-in',
        'Data pelanggan',
        'Pengeluaran dan laporan'
      ]
    ),
    medium: card(
      'Bisnis',
      'Jadwal dan komisi beres',
      'Untuk salon dengan booking dan beberapa stylist.',
      [
        'Semua di Starter',
        'Jadwal & booking tanpa bentrok',
        'Komisi stylist',
        'Jam kerja dan tukar shift'
      ],
      { badge: 'Paling lengkap' }
    ),
    full: SAME_AS_MEDIUM
  },
  bakery: {
    small: card(
      'Starter',
      'Pesanan tercatat rapi',
      'Untuk toko kue yang menerima pesanan dan DP.',
      [
        'Pesanan dengan tanggal ambil atau antar',
        'DP dan pelunasan',
        'Buka/tutup shift + selisih kas',
        'Pengeluaran'
      ]
    ),
    medium: card(
      'Bisnis',
      'Dapur tahu harus buat apa',
      'Untuk usaha pre-order dengan produksi harian.',
      ['Semua di Starter', 'Kalender pesanan', 'Rencana produksi per tanggal'],
      { badge: 'Paling lengkap' }
    ),
    full: SAME_AS_MEDIUM
  }
}
const PRICED_TYPES = Object.keys(CARDS)
// Each type is a section of its own: own version, own history. F&B keeps the
// name it had when it was the only one.
const pricingSection = (type) =>
  type === 'fnb' ? 'pricing' : `pricing_${type}`

// The defaults also complete a row saved before the cards existed.
const planCard = (preset) =>
  z.strictObject({
    shown: z.boolean().default(preset.shown),
    name: line(30).min(1).default(preset.name),
    badge: orNull(line(30)).default(preset.badge),
    tagline: line(60).min(1).default(preset.tagline),
    description: line(200).default(preset.description),
    monthly: price,
    yearly: price,
    features: z.array(line(80).min(1)).max(12).default(preset.features)
  })
// A null price reads "Hubungi kami" on the website.
const pricingSchema = (cards) =>
  z
    .strictObject({
      published: z.boolean(),
      plans: z.strictObject(
        Object.fromEntries(PLANS.map((key) => [key, planCard(cards[key])]))
      )
    })
    .refine((v) => Object.values(v.plans).some((p) => p.shown), {
      message: 'at least one card must be shown',
      path: ['plans']
    })
    .refine(
      (v) =>
        !v.published ||
        Object.values(v.plans).some(
          (p) => p.shown && (p.monthly !== null || p.yearly !== null)
        ),
      {
        message: 'at least one price is required before publishing',
        path: ['published']
      }
    )
const pricingDefault = (cards) => ({
  published: false,
  plans: Object.fromEntries(
    PLANS.map((key) => [key, { ...cards[key], monthly: null, yearly: null }])
  )
})
const perType = (build) =>
  Object.fromEntries(
    PRICED_TYPES.map((type) => [pricingSection(type), build(CARDS[type])])
  )

// Which modules the sign-up form on the website offers, per business type:
// not at all, as a choice, or as a choice that is already ticked. Modules
// outside the V1 scope cannot be offered, so they are not in the list.
const SIGNUP_CHOICES = ['hidden', 'optional', 'picked']
const signupSection = (type) => `signup_${type}`
const offeredModules = (type) =>
  CATALOG[type].modules.filter((module) => !module.phase2)
const signupDefault = (type) => ({
  modules: Object.fromEntries(
    offeredModules(type).map(({ key, plans }) => [
      key,
      plans.includes(DEFAULT_PLAN) ? 'picked' : 'optional'
    ])
  )
})
// The defaults complete a row saved before a module existed; keys of modules
// that are gone are dropped.
const signupSchema = (type) =>
  z.strictObject({
    modules: z.object(
      Object.fromEntries(
        Object.entries(signupDefault(type).modules).map(([key, choice]) => [
          key,
          z.enum(SIGNUP_CHOICES).default(choice)
        ])
      )
    )
  })
const perSignup = (build) =>
  Object.fromEntries(
    PRICED_TYPES.map((type) => [signupSection(type), build(type)])
  )

const count = (max) => z.number().int().min(1).max(max)

const whatsapp = z
  .string()
  .transform((value) => value.replace(/[\s()+.-]/g, '').replace(/^0/, '62'))
  .pipe(
    z.string().regex(/^62\d{8,13}$/, 'must be an Indonesian number, e.g. 0812…')
  )

const SCHEMAS = {
  ...perType(pricingSchema),
  ...perSignup(signupSchema),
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
  ...perType(pricingDefault),
  ...perSignup(signupDefault),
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

// What the website may see: the shown cards always, their prices once published.
// E-mail identity and demo limits stay internal.
async function publicSettings() {
  const settings = await readSettings()
  return {
    pricing: {
      currency: 'IDR',
      per: 'outlet',
      types: PRICED_TYPES.map((type) => {
        const { published, plans } = settings[pricingSection(type)].value
        return {
          key: type,
          plans: PLANS.filter((key) => plans[key].shown).map((key) => {
            const { shown: _shown, ...plan } = plans[key]
            return {
              key,
              ...plan,
              ...(published ? {} : { monthly: null, yearly: null })
            }
          })
        }
      })
    },
    contact: settings.contact.value
  }
}

module.exports = {
  whatsapp,
  offeredModules,
  signupSection,
  SCHEMAS,
  DEFAULTS,
  SECTIONS,
  view,
  readSettings,
  publicSettings
}
