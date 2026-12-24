'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// Booking server (BOOKING-BA §4–6, batch B43): setup, booking life cycle,
// payments, no double booking under load, hold expiry, tenant isolation.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [] }
const HOUR = 3600000
const DAY = 24 * HOUR
// Whole days ahead, so nothing here is inside the 72 h reschedule cutoff.
const base = Math.floor(Date.now() / DAY) * DAY + 30 * DAY
let slot = 0
/** A fresh two-hour window per call: tests never compete for time. */
const nextWindow = () => {
  const start = base + slot++ * 4 * HOUR
  return { startAt: new Date(start).toISOString(), endAt: new Date(start + 2 * HOUR).toISOString() }
}

let platformToken
let owner
let kasir
let other
let car
let pkg

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({ userName: `bkg_${uniq()}`, email: `bkg_${uniq()}@test.com`, roleType, store, status: 'active' })
  created.users.push(user.id)
  return user
}
const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

const caller = (token, store) => {
  const send = (method) => (path, body, headers = {}) => {
    const r = request(app)[method](`/booking${path}`).set('Authorization', `Bearer ${token}`).set(headers).query({ store })
    return body === undefined ? r : r.send(body)
  }
  return { store, get: send('get'), post: send('post'), patch: send('patch'), del: send('delete') }
}
const provision = async () => {
  const key = `bkg-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'booking',
      tenant: { code: `bkg-${uniq()}`.toLowerCase(), name: 'Rental Contoh', plan: 'full' },
      outlet: { name: 'Outlet Contoh', timezone: 'Asia/Jakarta', openTime: '08:00', closeTime: '20:00' },
      owner: { fullName: 'Owner Contoh', userName: `bkg_own_${uniq()}` }
    })
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  const token = await tokenFor(await db.user.findByPk(res.body.owner.id))
  return { ...caller(token, res.body.outlet.id), tenantId: res.body.tenant.id }
}
const bookingBody = (extra = {}) => ({
  storeId: String(owner.store),
  customerName: 'Budi',
  customerPhone: '081234567890',
  ...nextWindow(),
  resourceIds: [car.id],
  items: [{ packageId: pkg.id, name: pkg.name, qty: 1, unitPrice: 500000, totalPrice: 1 }],
  discount: 0,
  depositAmount: 150000,
  status: 'pending_payment',
  ...extra
})
const book = async (extra, who = owner) => {
  const res = await who.post('/bookings', bookingBody(extra))
  if (res.status !== 201) throw new Error(`${res.status} ${JSON.stringify(res.body)}`)
  return res.body
}
const pay = (id, body, who = owner, headers) => who.post(`/bookings/${id}/payments`, { method: 'cash', ...body }, headers)
const move = (id, status, extra = {}, who = owner) => who.post(`/bookings/${id}/transition`, { status, ...extra })
const newCar = async (extra = {}) => (await owner.post('/resources', { type: 'unit', name: `Mobil ${uniq()}`, ...extra })).body

beforeAll(async () => {
  platformToken = await tokenFor(await mkUser('super_admin', null))
  owner = await provision()
  other = await provision()
  kasir = caller(await tokenFor(await mkUser('kasir', owner.store)), owner.store)
  car = await newCar({ name: 'Avanza', code: 'MBL-1' })
  pkg = (await owner.post('/packages', { name: 'Sewa harian', category: 'rental_mobil', pricingMode: 'fixed', basePrice: 500000, depositType: 'percent', depositValue: 30 })).body
})

afterAll(async () => {
  const where = { tenantId: created.tenants }
  if (created.keys.length) await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  await db.sequelize.transaction(async (t) => {
    await db.sequelize.query(`SET LOCAL booking.ledger_maintenance = 'on'`, { transaction: t })
    for (const m of ['booking_payment', 'booking_status_history', 'booking_resource_slot', 'booking_item', 'booking', 'booking_package', 'booking_resource_availability', 'booking_resource', 'member']) {
      await db[m].destroy({ where, force: true, transaction: t })
    }
  })
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  await db.location.destroy({ where, force: true })
  await db.auditLog.destroy({ where, force: true, __auditMaintenance: true })
  await db.tenant.destroy({ where: { id: created.tenants }, force: true })
  await db.sequelize.close()
})

test('the Booking app may call the API from its own address (CORS)', async () => {
  const origin = 'https://fe-booking-app-three.vercel.app'
  const res = await request(app).options('/auth/login').set('Origin', origin).set('Access-Control-Request-Method', 'POST')
  expect(res.headers['access-control-allow-origin']).toBe(origin)
})

describe('setup', () => {
  test('resources: weekly hours are replaced as a whole, code is unique, kasir only reads', async () => {
    const week = [{ dayOfWeek: 1, startTime: '08:00', endTime: '17:00', available: true }]
    const res = await owner.post('/resources', { type: 'person', name: 'Sari MUA', code: 'mua-1', availability: week })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ storeId: String(owner.store), capacity: 1, active: true, availability: week })

    const patched = await owner.patch(`/resources/${res.body.id}`, { availability: [], bufferAfterMin: 30 })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ availability: [], bufferAfterMin: 30, code: 'mua-1', name: 'Sari MUA' })

    const dup = await owner.post('/resources', { type: 'person', name: 'Lain', code: 'MUA-1' })
    expect([dup.status, dup.body.code]).toEqual([409, 'DUPLICATE'])
    expect((await kasir.get('/resources')).status).toBe(200)
    expect((await kasir.post('/resources', { type: 'unit', name: 'X' })).status).toBe(403)
  })

  test('packages: percent deposits stop at 100', async () => {
    const bad = await owner.patch(`/packages/${pkg.id}`, { depositValue: 101 })
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED'])
    const ok = await owner.patch(`/packages/${pkg.id}`, { description: 'Lepas kunci' })
    expect(ok.body).toMatchObject({ description: 'Lepas kunci', depositValue: 30, basePrice: 500000 })
  })

  test('customers: phone is unique per business and searchable', async () => {
    const res = await kasir.post('/customers', { name: 'Rina', phone: '0812-9999-0001', email: null, notes: null, address: 'Jl. Mawar' })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ name: 'Rina', phone: '081299990001', address: 'Jl. Mawar' })
    const dup = await owner.post('/customers', { name: 'Rina 2', phone: '+6281299990001' })
    expect([dup.status, dup.body.code]).toEqual([409, 'DUPLICATE'])
    expect((await owner.get('/customers').query({ q: '99990001' })).body.data.map((c) => c.name)).toEqual(['Rina'])
    // The same person may be a customer of another business.
    expect((await other.post('/customers', { name: 'Rina', phone: '081299990001' })).status).toBe(201)
  })

  test('settings: only the owner, and the context serves them', async () => {
    expect((await kasir.patch('/settings', { holdHours: 48 })).status).toBe(403)
    expect((await owner.patch('/settings', { profile: 'rental', holdHours: 48 })).status).toBe(200)
    const ctx = await owner.get('/context')
    expect(ctx.body.tenant).toMatchObject({ profile: 'rental', settings: { holdHours: 48, dpPercentDefault: 30 } })
  })
})

describe('life cycle', () => {
  test('booking → DP → confirmed → running → paid off → completed, with a full trail', async () => {
    const b = await book({}, kasir)
    expect(b.code).toMatch(/^BKG-\d{6}-\d{3}$/)
    expect(b).toMatchObject({ status: 'pending_payment', total: 500000, paidAmount: 0, balanceAmount: 500000, resourceIds: [car.id] })
    expect(b.items[0].totalPrice).toBe(500000) // the client's own total is ignored

    expect((await move(b.id, 'confirmed')).body.code).toBe('DEPOSIT_REQUIRED')
    expect((await pay(b.id, { amount: 150000, method: 'transfer' })).body.code).toBe('REFERENCE_REQUIRED')
    expect((await pay(b.id, { amount: 500001 })).body.code).toBe('OVERPAYMENT')
    expect((await pay(b.id, { amount: 150000, method: 'transfer', reference: 'TRX-1' }, kasir)).status).toBe(201)
    expect((await move(b.id, 'confirmed', {}, kasir)).body.status).toBe('confirmed')
    expect((await move(b.id, 'in_progress')).body.status).toBe('in_progress')
    expect((await move(b.id, 'completed')).body.code).toBe('PAYMENT_REQUIRED')
    expect((await pay(b.id, { kind: 'balance', amount: 350000 })).status).toBe(201)
    expect((await move(b.id, 'completed')).body).toMatchObject({ status: 'completed', paidAmount: 500000, balanceAmount: 0 })
    expect((await move(b.id, 'cancelled', { reason: 'x', actor: 'store' })).body.code).toBe('INVALID_TRANSITION')

    const payments = await owner.get(`/bookings/${b.id}/payments`)
    expect(payments.body.data.map((p) => [p.kind, p.amount, p.reference])).toEqual([['deposit', 150000, 'TRX-1'], ['balance', 350000, null]])
    const trail = await db.booking_status_history.findAll({ where: { bookingId: b.id }, order: [['id', 'ASC']] })
    expect(trail.map((h) => h.event)).toEqual(['created', 'payment', 'transition', 'transition', 'payment', 'transition'])
    await expect(trail[0].destroy()).rejects.toThrow(/append-only/)
  })

  test('cancelling needs a reason and who cancelled; it frees the slot; only the owner refunds', async () => {
    const b = await book()
    await pay(b.id, { amount: 150000 })
    expect((await move(b.id, 'cancelled')).status).toBe(400)
    expect((await move(b.id, 'cancelled', { reason: 'Sakit' })).status).toBe(400)
    expect((await move(b.id, 'cancelled', { reason: 'Sakit', actor: 'customer' })).body).toMatchObject({ status: 'cancelled', cancelReason: 'Sakit', cancelActor: 'customer' })
    expect((await book({ startAt: b.startAt, endAt: b.endAt })).status).toBe('pending_payment')

    const refund = { kind: 'refund', amount: 150000, note: 'Kebijakan toko' }
    expect((await pay(b.id, refund, kasir)).status).toBe(403)
    expect((await pay(b.id, { ...refund, amount: 150001 })).body.code).toBe('REFUND_EXCEEDS_PAID')
    expect((await pay(b.id, { ...refund, note: null })).status).toBe(400)
    expect((await pay(b.id, refund)).status).toBe(201)
    expect((await owner.get(`/bookings/${b.id}`)).body.paidAmount).toBe(0)
  })

  test('a draft holds nothing, and claims its slot when it becomes a booking', async () => {
    const when = nextWindow()
    const draft = await book({ ...when, status: 'draft' })
    const winner = await book(when)
    const res = await move(draft.id, 'pending_payment')
    expect([res.status, res.body.code, res.body.details.conflictWith]).toEqual([409, 'SLOT_TAKEN', winner.code])
    expect((await owner.del(`/bookings/${draft.id}`)).body).toEqual({ ok: true })
    expect((await owner.get(`/bookings/${draft.id}`)).status).toBe(404)
    expect((await owner.del(`/bookings/${winner.id}`)).body.code).toBe('INVALID_TRANSITION')
  })

  test('a booking may start confirmed only without a deposit', async () => {
    const res = await owner.post('/bookings', bookingBody({ status: 'confirmed' }))
    expect([res.status, res.body.code]).toEqual([409, 'DEPOSIT_REQUIRED'])
    expect((await book({ status: 'confirmed', depositAmount: 0 })).status).toBe('confirmed')
  })

  test('the edit form sends everything back: unchanged times are not a move', async () => {
    const b = await book()
    const same = { ...bookingBody(), startAt: b.startAt, endAt: b.endAt, notes: 'Bawa SIM', status: 'pending_payment' }
    const edited = await owner.patch(`/bookings/${b.id}`, same)
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ notes: 'Bawa SIM', startAt: b.startAt, resourceIds: [car.id] })
    expect(await db.booking_status_history.count({ where: { bookingId: b.id, event: 'reschedule' } })).toBe(0)

    await pay(b.id, { amount: 400000 })
    const cheaper = await owner.patch(`/bookings/${b.id}`, { discount: 200000 })
    expect([cheaper.status, cheaper.body.code]).toEqual([409, 'OVERPAYMENT'])
  })
})

describe('schedule', () => {
  test('buffers count, inactive and closed resources are refused', async () => {
    const r = await newCar({ bufferAfterMin: 60, availability: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, startTime: '08:00', endTime: '20:00' })) })
    const day = new Date(base + 100 * DAY).toISOString().slice(0, 10)
    const at = (hhmm) => new Date(`${day}T${hhmm}:00+07:00`).toISOString()
    const first = await book({ resourceIds: [r.id], startAt: at('09:00'), endAt: at('11:00') })
    const clash = await owner.post('/bookings', bookingBody({ resourceIds: [r.id], startAt: at('11:30'), endAt: at('13:00') }))
    expect([clash.status, clash.body.code, clash.body.details.conflictWith]).toEqual([409, 'SLOT_TAKEN', first.code])
    expect((await book({ resourceIds: [r.id], startAt: at('12:00'), endAt: at('13:00') })).code).toBeTruthy()
    const late = await owner.post('/bookings', bookingBody({ resourceIds: [r.id], startAt: at('19:00'), endAt: at('21:00') }))
    expect(late.body.code).toBe('OUTSIDE_AVAILABILITY')

    await owner.patch(`/resources/${r.id}`, { active: false })
    const off = await owner.post('/bookings', bookingBody({ resourceIds: [r.id], startAt: at('15:00'), endAt: at('16:00') }))
    expect(off.body.code).toBe('RESOURCE_INACTIVE')
    // The booking that already has it can still move.
    expect((await owner.post(`/bookings/${first.id}/reschedule`, { startAt: at('15:00'), endAt: at('16:00') })).status).toBe(200)
  })

  test('reschedule: into a taken slot is refused and changes nothing; late moves need the owner', async () => {
    const a = await book()
    const b = await book()
    const taken = await owner.post(`/bookings/${b.id}/reschedule`, { startAt: a.startAt, endAt: a.endAt })
    expect(taken.body.code).toBe('SLOT_TAKEN')
    expect((await owner.get(`/bookings/${b.id}`)).body).toMatchObject({ startAt: b.startAt, resourceIds: [car.id] })

    const soon = new Date(Math.floor(Date.now() / HOUR) * HOUR + 24 * HOUR)
    const c = await book({ startAt: soon.toISOString(), endAt: new Date(soon.getTime() + HOUR).toISOString() })
    const to = nextWindow()
    expect((await kasir.post(`/bookings/${c.id}/reschedule`, to)).body.code).toBe('RESCHEDULE_NOT_ALLOWED')
    expect((await owner.post(`/bookings/${c.id}/reschedule`, to)).body).toMatchObject(to)
  })

  test('10 bookings at once for one car: exactly one wins', async () => {
    const extra = nextWindow()
    const results = await Promise.all(Array.from({ length: 10 }, () => owner.post('/bookings', bookingBody(extra))))
    expect(results.filter((r) => r.status === 201)).toHaveLength(1)
    expect(results.filter((r) => r.status === 409 && r.body.code === 'SLOT_TAKEN')).toHaveLength(9)
  })

  test('crossing pairs of resources queue instead of deadlocking', async () => {
    const [x, y] = [await newCar(), await newCar()]
    const extra = nextWindow()
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => owner.post('/bookings', bookingBody({ ...extra, resourceIds: i % 2 ? [x.id, y.id] : [y.id, x.id] })))
    )
    expect(results.map((r) => r.status).sort()).toEqual([201, ...Array(7).fill(409)])
  })
})

describe('retries', () => {
  test('the same key books once, even when both arrive together', async () => {
    const body = bookingBody()
    const key = { 'Idempotency-Key': uniq() }
    const [a, b] = await Promise.all([owner.post('/bookings', body, key), owner.post('/bookings', body, key)])
    expect([a.status, b.status].sort()).toEqual([200, 201])
    expect(a.body.id).toBe(b.body.id)
    const changed = await owner.post('/bookings', { ...body, notes: 'beda' }, key)
    expect([changed.status, changed.body.code]).toEqual([409, 'IDEMPOTENCY_MISMATCH'])
  })

  test('the same key pays once', async () => {
    const b = await book()
    const key = { 'Idempotency-Key': uniq() }
    const res = await Promise.all([1, 2, 3].map(() => pay(b.id, { amount: 150000 }, owner, key)))
    expect(res.map((r) => r.status).sort()).toEqual([200, 200, 201])
    expect((await owner.get(`/bookings/${b.id}`)).body.paidAmount).toBe(150000)
  })
})

test('an unpaid hold expires and frees its slot; one with money in it stays', async () => {
  const lapse = (id) => db.booking.update({ holdUntil: new Date(Date.now() - 1000) }, { where: { id } })
  const unpaid = await book()
  const paid = await book()
  await pay(paid.id, { amount: 1000 })
  await lapse([unpaid.id, paid.id])

  expect((await book({ startAt: unpaid.startAt, endAt: unpaid.endAt })).status).toBe('pending_payment')
  expect((await owner.get(`/bookings/${unpaid.id}`)).body.status).toBe('expired')
  expect((await pay(unpaid.id, { amount: 1000 })).body.code).toBe('HOLD_EXPIRED')
  expect((await owner.get(`/bookings/${paid.id}`)).body.status).toBe('pending_payment')
})

test('another business sees and changes nothing (404)', async () => {
  const b = await book()
  expect((await other.get(`/bookings/${b.id}`)).status).toBe(404)
  expect((await other.patch(`/bookings/${b.id}`, { notes: 'x' })).status).toBe(404)
  expect((await move(b.id, 'cancelled', { reason: 'x', actor: 'store' }, other)).status).toBe(404)
  expect((await pay(b.id, { amount: 1 }, other)).status).toBe(404)
  expect((await other.patch(`/resources/${car.id}`, { name: 'x' })).status).toBe(404)
  expect((await other.patch(`/packages/${pkg.id}`, { name: 'x' })).status).toBe(404)
  const foreign = await other.post('/bookings', bookingBody({ storeId: String(other.store), items: [{ name: 'A', qty: 1, unitPrice: 1000000 }] }))
  expect(foreign.status).toBe(404) // our car in their booking
  expect((await other.get('/resources')).body.data).toEqual([])
})

test('crew see only bookings of the resource linked to their login', async () => {
  const user = await mkUser('user', owner.store)
  const crew = caller(await tokenFor(user), owner.store)
  const mua = (await owner.post('/resources', { type: 'person', name: `Crew ${uniq()}`, userId: String(user.id) })).body
  const mine = await book({ resourceIds: [mua.id] })
  const notMine = await book()
  const range = { from: new Date(base - DAY).toISOString().slice(0, 10), to: new Date(base + 120 * DAY).toISOString().slice(0, 10) }
  expect((await crew.get('/bookings').query(range)).body.data.map((b) => b.id)).toEqual([mine.id])
  expect((await crew.get(`/bookings/${mine.id}`)).status).toBe(200)
  expect((await crew.get(`/bookings/${notMine.id}`)).status).toBe(404)
  expect((await crew.post('/bookings', bookingBody())).status).toBe(403)
})

test('the report adds up for its own range', async () => {
  const day = new Date(base + 200 * DAY).toISOString().slice(0, 10)
  const at = (h) => ({ startAt: new Date(`${day}T${h}:00:00+07:00`).toISOString(), endAt: new Date(`${day}T${h}:30:00+07:00`).toISOString() })
  const done = await book(at('08'))
  await pay(done.id, { amount: 150000 })
  await pay(done.id, { kind: 'balance', amount: 350000 })
  await move(done.id, 'confirmed')
  await move(done.id, 'completed')
  const open = await book(at('10'))
  await pay(open.id, { amount: 150000 })
  await move((await book(at('12'))).id, 'cancelled', { reason: 'x', actor: 'store' })
  await book({ ...at('14'), status: 'draft' })

  const res = await owner.get('/reports/summary').query({ from: day, to: day })
  expect(res.body).toEqual({ revenue: 500000, depositReceived: 300000, outstanding: 350000, bookingCount: 3, cancelledCount: 1, noShowCount: 0 })
  expect((await kasir.get('/reports/summary').query({ from: day, to: day })).status).toBe(403)
})
