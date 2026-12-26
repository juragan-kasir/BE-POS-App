'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// The payment dialogs send `reference: null` when the optional Referensi
// field is empty. The schema only took a string, so paying a supplier in
// cash was refused with 400 "expected string, received null".
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const { withTestTenant } = require('../test-helpers/fixtures')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const tag = `ppnull_${Date.now().toString(36)}`
let store
let supplier
let user
let token
let po

beforeAll(async () => {
  store = await db.location.create(await withTestTenant({ name: `${tag}_store`, status: 'active' }))
  supplier = await db.supplier.create({ name: `${tag}_sup`, phone: tag, store: [store.id] })
  user = await db.user.create({
    userName: `${tag}_admin`,
    email: `${tag}@test.com`,
    roleType: 'admin',
    userType: 'admin',
    store: store.id,
    status: 'active'
  })
  token = await signSessionToken(
    { id: user.id, userName: user.userName, roleType: 'admin', store: store.id },
    JWT_SECRET
  )
  po = await db.purchase_order.create({
    store: store.id,
    orderNumber: `${tag}-PO`,
    totalAmount: 103000,
    finalAmount: 103000,
    status: 'ordered'
  })
})

afterAll(async () => {
  await db.purchase_payment.destroy({ where: { purchaseOrder: po.id }, force: true })
  const journals = await db.journal_entry.findAll({ where: { store: store.id } })
  await db.journal_entry_line.destroy({ where: { journalEntry: journals.map((j) => j.id) }, force: true })
  await db.journal_entry.destroy({ where: { store: store.id }, force: true })
  await db.purchase_order.destroy({ where: { id: po.id }, force: true })
  await db.supplier.destroy({ where: { id: supplier.id }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: user.id } })
})

const pay = (body) =>
  request(app)
    .post('/purchase-payment/create')
    .set('Authorization', `Bearer ${token}`)
    .send({ store: store.id, purchaseOrder: po.id, supplier: supplier.id, paymentMethod: 'cash', ...body })

test('a payment without a reference or notes is recorded', async () => {
  const res = await pay({ amount: 100000, reference: null, notes: null, idempotencyKey: `${tag}-1` })
  expect(res.status).toBe(201)
  const row = await db.purchase_payment.findByPk(res.body.data.id)
  expect(Number(row.amount)).toBe(100000)
  expect(row.reference).toBeNull()
  expect(row.notes).toBeNull()
})

test('a reference that is given is kept', async () => {
  const res = await pay({ amount: 3000, reference: 'Tunai pasar', idempotencyKey: `${tag}-2` })
  expect(res.status).toBe(201)
  expect(res.body.data.reference).toBe('Tunai pasar')
})
