'use strict'

const { z } = require('zod')

// Request schemas of the /booking/* API, from FE-BOOKING-App
// src/api/contract.ts. Keep both files in sync: the FE parses every response
// with the same shapes, so a drift fails loudly.

// 100 billion rupiah: far above any real booking, far below 2^53.
const Money = z.number().int().nonnegative().max(100_000_000_000)
const Id = z.union([z.string().min(1), z.number().int().positive()]).transform(String)
const IsoDateTime = z.iso.datetime({ offset: true })
const IsoDate = z.iso.date()
const HHmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Format jam HH:mm')
const text = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v || null)

const PROFILES = ['eo', 'wedding', 'mua', 'rental', 'mixed']
const CANCEL_ACTORS = ['customer', 'store']

const Availability = z
  .object({
    dayOfWeek: z.number().int().min(0).max(6),
    startTime: HHmm,
    endTime: HHmm,
    available: z.boolean().default(true)
  })
  .refine((a) => a.endTime > a.startTime, { message: 'Jam selesai harus setelah jam mulai', path: ['endTime'] })

const resourceFields = {
  type: z.enum(['person', 'unit', 'venue']),
  name: z.string().trim().min(1, 'Nama wajib diisi').max(80),
  code: text(20),
  // OQ-BKG-03: three identical cars are three resources.
  capacity: z.number().int().min(1).max(1, 'Buat satu resource per unit').optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  active: z.boolean(),
  bufferBeforeMin: z.number().int().min(0).max(1440),
  bufferAfterMin: z.number().int().min(0).max(1440),
  availability: z.array(Availability).max(50),
  userId: Id.nullish()
}
const ResourceInput = z.object({
  ...resourceFields,
  color: resourceFields.color.default('#059669'),
  active: resourceFields.active.default(true),
  bufferBeforeMin: resourceFields.bufferBeforeMin.default(0),
  bufferAfterMin: resourceFields.bufferAfterMin.default(0),
  availability: resourceFields.availability.default([])
})
const ResourcePatch = z.object(resourceFields).partial()

const packageFields = {
  name: z.string().trim().min(1, 'Nama wajib diisi').max(80),
  category: z.enum(['eo', 'wedding', 'mua', 'rental_ps', 'rental_mobil', 'other']),
  pricingMode: z.enum(['fixed', 'per_hour', 'per_day']),
  basePrice: Money,
  depositType: z.enum(['percent', 'fixed']),
  depositValue: Money,
  durationMin: z.number().int().min(0).max(43200),
  active: z.boolean(),
  description: text(500)
}
const PackageInput = z.object({
  ...packageFields,
  durationMin: packageFields.durationMin.default(0),
  active: packageFields.active.default(true)
})
const PackagePatch = z.object(packageFields).partial()

const CustomerInput = z.object({
  name: z.string().trim().min(1, 'Nama wajib diisi').max(80),
  phone: z.string().trim().min(8).max(20),
  email: z.preprocess((v) => (v === '' ? null : v), z.email('Email tidak valid').max(120).nullish()),
  notes: text(500),
  address: text(255)
})

const SettingsPatch = z
  .object({
    profile: z.enum(PROFILES),
    dpPercentDefault: z.number().int().min(0).max(100),
    cancelCutoffHours: z.number().int().min(0).max(720),
    holdHours: z.number().int().min(1).max(720)
  })
  .partial()

const BookingItem = z.object({
  packageId: Id.nullish(),
  name: z.string().trim().min(1).max(150),
  qty: z.number().int().min(1).max(10000),
  unitPrice: Money
})

const bookingFields = {
  customerId: Id.nullish(),
  customerName: z.string().trim().min(1, 'Nama pelanggan wajib diisi').max(80),
  customerPhone: z.string().trim().min(8, 'Nomor HP wajib diisi').max(20),
  customerAddress: text(255),
  startAt: IsoDateTime,
  endAt: IsoDateTime,
  notes: text(500),
  resourceIds: z.array(Id).max(50),
  items: z.array(BookingItem).min(1, 'Pilih paket dulu').max(50),
  discount: Money,
  depositAmount: Money,
  status: z.enum(['draft', 'pending_payment', 'confirmed'])
}
const BookingInput = z.object({
  ...bookingFields,
  resourceIds: bookingFields.resourceIds.default([]),
  discount: bookingFields.discount.default(0),
  status: bookingFields.status.default('pending_payment')
})
const BookingPatch = z.object(bookingFields).partial()

const RescheduleInput = z.object({
  startAt: IsoDateTime,
  endAt: IsoDateTime,
  resourceIds: bookingFields.resourceIds.optional()
})

const TransitionInput = z
  .object({ status: z.string().max(20), reason: text(200), actor: z.enum(CANCEL_ACTORS).nullish() })
  // BR-BKG-014
  .refine((t) => !['cancelled', 'no_show'].includes(t.status) || t.reason, { message: 'Alasan wajib diisi', path: ['reason'] })
  .refine((t) => t.status !== 'cancelled' || t.actor, { message: 'Pilih siapa yang membatalkan', path: ['actor'] })

const PaymentInput = z.object({
  kind: z.enum(['deposit', 'balance', 'refund']).default('deposit'),
  method: z.enum(['cash', 'qris', 'transfer', 'card', 'other']),
  amount: Money.min(1, 'Nominal harus lebih dari 0'),
  reference: text(60),
  note: text(200)
})

const DateRange = z
  .object({ from: IsoDate, to: IsoDate })
  .refine((r) => r.to >= r.from, { message: 'Tanggal akhir sebelum tanggal awal', path: ['to'] })

module.exports = {
  ResourceInput,
  ResourcePatch,
  PackageInput,
  PackagePatch,
  CustomerInput,
  SettingsPatch,
  BookingInput,
  BookingPatch,
  RescheduleInput,
  TransitionInput,
  PaymentInput,
  DateRange
}
