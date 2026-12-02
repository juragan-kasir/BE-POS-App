'use strict'

process.env.NODE_ENV = 'test'

// T-4 (FE audit 12-02): the public QR menu answered 200 with an empty menu
// for an outlet that does not exist, so BISA showed "Menu belum tersedia"
// instead of its "QR ini tidak dikenali" screen (it maps 404 → not_found).
const request = require('supertest')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const unique = (p) => `${p}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`

let active
let inactive

beforeAll(async () => {
  active = await db.location.create(await withTestTenant({ name: unique('CM_ACTIVE'), status: 'active' }))
  inactive = await db.location.create(await withTestTenant({ name: unique('CM_INACTIVE'), status: 'inactive' }))
})

afterAll(async () => {
  await db.location.destroy({ where: { id: [active?.id, inactive?.id].filter(Boolean) }, force: true })
})

test('an outlet that does not exist is 404 STORE_NOT_FOUND', async () => {
  const max = (await db.location.max('id', { paranoid: false })) || 0
  const res = await request(app).get('/order/customer-menu').query({ store: max + 1000 })
  expect(res.status).toBe(404)
  expect(res.body.code).toBe('STORE_NOT_FOUND')
})

test('an inactive outlet is 404 STORE_NOT_FOUND', async () => {
  const res = await request(app).get('/order/customer-menu').query({ store: inactive.id })
  expect(res.status).toBe(404)
  expect(res.body.code).toBe('STORE_NOT_FOUND')
})

test('a deleted outlet is 404 STORE_NOT_FOUND', async () => {
  const gone = await db.location.create(await withTestTenant({ name: unique('CM_GONE'), status: 'active' }))
  await gone.destroy()
  const res = await request(app).get('/order/customer-menu').query({ store: gone.id })
  await db.location.destroy({ where: { id: gone.id }, force: true })
  expect(res.status).toBe(404)
})

test('an active outlet still gets its menu', async () => {
  const res = await request(app).get('/order/customer-menu').query({ store: active.id })
  expect(res.status).toBe(200)
  expect(res.body.data).toHaveProperty('products')
})
