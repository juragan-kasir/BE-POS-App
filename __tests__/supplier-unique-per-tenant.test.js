'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// Supplier name, phone and email were unique across every business on the
// platform: once one stall had a supplier called "Pasar", no other business
// could add its own, and the 409 told it that someone else had one.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const tag = `sut_${Date.now().toString(36)}`
const tenants = []
const stores = []
const users = []
let A
let B

const business = async (k) => {
  const tenant = await db.tenant.create({ code: `${tag}${k}`.toUpperCase(), name: `${tag}_${k}` })
  tenants.push(tenant.id)
  const outlets = []
  for (const n of [1, 2]) {
    const l = await db.location.create({ name: `${tag}_${k}${n}`, status: 'active', tenantId: tenant.id })
    stores.push(l.id)
    outlets.push(l.id)
  }
  const tokens = []
  for (const store of outlets) {
    const u = await db.user.create({
      userName: `${tag}_${store}`,
      email: `${tag}_${store}@test.com`,
      roleType: 'admin',
      userType: 'admin',
      status: 'active',
      store
    })
    users.push(u.id)
    tokens.push(await signSessionToken({ id: u.id, userName: u.userName, roleType: 'admin', store }, JWT_SECRET))
  }
  return { outlets, tokens }
}

beforeAll(async () => {
  A = await business('A')
  B = await business('B')
})

afterAll(async () => {
  await db.supplier.destroy({ where: { name: { [db.Sequelize.Op.like]: `${tag}%` } }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: users } })
  await db.user.destroy({ where: { id: users }, force: true })
  await db.location.destroy({ where: { id: stores }, force: true })
  await db.tenant.destroy({ where: { id: tenants }, force: true })
})

const send = (token, method, path, body) =>
  request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body)
const pasar = { name: `${tag} Pasar`, phone: '081200001111', email: `${tag}@pasar.test`, status: 'active' }

test('two businesses may each have a supplier with the same name, phone and email', async () => {
  const a = await send(A.tokens[0], 'post', '/supplier', { ...pasar, store: [A.outlets[0]] })
  expect(a.status).toBe(201)
  const b = await send(B.tokens[0], 'post', '/supplier', { ...pasar, store: [B.outlets[0]] })
  expect(b.status).toBe(201)
})

test('inside one business the name and the phone stay unique, also from another outlet', async () => {
  const name = await send(A.tokens[1], 'post', '/supplier', { name: pasar.name.toUpperCase(), phone: '081200002222', store: [A.outlets[1]] })
  expect(name.status).toBe(409)
  const phone = await send(A.tokens[1], 'post', '/supplier', { name: `${tag} Lain`, phone: pasar.phone, store: [A.outlets[1]] })
  expect(phone.status).toBe(409)
})

test('an edit is compared with the own business only', async () => {
  const b2 = await send(B.tokens[0], 'post', '/supplier', { name: `${tag} Daging`, phone: '081200003333', store: [B.outlets[0]] })
  expect(b2.status).toBe(201)
  const a2 = await send(A.tokens[0], 'post', '/supplier', { name: `${tag} Sapi`, phone: '081200004444', store: [A.outlets[0]] })
  expect(a2.status).toBe(201)
  const path = `/supplier/${a2.body.data.id}`
  const free = await send(A.tokens[0], 'put', path, { name: `${tag} Daging`, phone: '081200003333', store: [A.outlets[0]] })
  expect(free.status).toBe(200)
  const taken = await send(A.tokens[0], 'put', path, { name: pasar.name, phone: '081200003333', store: [A.outlets[0]] })
  expect(taken.status).toBe(409)
})
