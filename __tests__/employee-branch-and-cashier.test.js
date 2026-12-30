process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const stamp = `${Date.now()}${Math.floor(Math.random() * 1e4)}`
let seq = 0
const unique = (key) => `eb_${key}_${stamp}_${++seq}`.toLowerCase()

let tenant, otherTenant, main, branch, foreign, owner, admin, ownerToken, adminToken

const makeStore = (key, tenantId) => db.location.create({ name: unique(key), status: 'active', tenantId })
const makeUser = (key, roleType, store) =>
  db.user.create({ userName: unique(key), email: `${unique(key)}@test.com`, password: 'Rahasia123!', fullName: key, userType: 'admin', roleType, status: 'active', store })
const call = (method, url, token) => request(app)[method](url).set('Authorization', `Bearer ${token}`)
const add = (body, token = ownerToken) =>
  call('post', '/employee/add-employee', token).send({ userName: unique('emp'), password: 'Rahasia123!', confirmPassword: 'Rahasia123!', fullName: 'Karyawan', store: main.id, ...body })

beforeAll(async () => {
  tenant = await db.tenant.create({ code: unique('t'), name: 'Toko Bercabang' })
  otherTenant = await db.tenant.create({ code: unique('t'), name: 'Usaha Lain' })
  main = await makeStore('main', tenant.id)
  branch = await makeStore('branch', tenant.id)
  foreign = await makeStore('foreign', otherTenant.id)
  owner = await makeUser('owner', 'super_admin', main.id)
  await db.tenantMembership.create({ userId: owner.id, tenantId: tenant.id, role: 'tenant_admin', status: 'ACTIVE' })
  admin = await makeUser('admin', 'admin', main.id)
  ownerToken = await signSessionToken({ id: owner.id, roleType: 'super_admin', store: main.id }, JWT_SECRET)
  adminToken = await signSessionToken({ id: admin.id, roleType: 'admin', store: main.id }, JWT_SECRET)
})

afterAll(async () => {
  const store = [main?.id, branch?.id, foreign?.id].filter(Boolean)
  const ids = (await db.user.findAll({ where: { store }, attributes: ['id'], paranoid: false })).map((u) => u.id)
  await db.notification.destroy({ where: { referenceType: 'employee', referenceId: ids }, force: true }).catch(() => {})
  await db.tenantMembership.destroy({ where: { userId: ids }, force: true }).catch(() => {})
  await db.user.destroy({ where: { id: ids }, force: true }).catch(() => {})
  await db.role.destroy({ where: { store }, force: true }).catch(() => {})
  await db.location.destroy({ where: { id: store }, force: true }).catch(() => {})
  await db.tenant.destroy({ where: { id: [tenant?.id, otherTenant?.id].filter(Boolean) }, force: true }).catch(() => {})
})

describe('an employee without an email', () => {
  test('a second one can be added, and clearing an email works', async () => {
    const first = await add({ email: '' })
    const second = await add({})
    expect([first.status, second.status]).toEqual([200, 200])
    expect((await db.user.findByPk(second.body.data.id)).email).toBeNull()

    const third = await add({ email: `${unique('mail')}@test.com` })
    const cleared = await call('put', '/employee/edit-employee', ownerToken).send({ id: third.body.data.id, email: '' })
    expect(cleared.status).toBe(200)
    expect((await db.user.findByPk(third.body.data.id)).email).toBeNull()
  })
})

describe('a drawn employee number that is already taken', () => {
  const crypto = require('crypto')
  afterEach(() => jest.restoreAllMocks())
  // The first draw returns `number`, later draws are really random.
  const drawFirst = (number) => {
    const real = crypto.randomInt
    let first = true
    jest.spyOn(crypto, 'randomInt').mockImplementation((...args) => {
      if (args[0] === 100000 && first) { first = false; return Number(number) }
      return real(...args)
    })
    jest.spyOn(Math, 'random').mockReturnValueOnce((Number(number) - 100000) / 900000 + 1e-9)
  }

  test('adding an employee draws again, also when the holder was deleted', async () => {
    const holder = await db.user.findByPk((await add({})).body.data.id)
    drawFirst(holder.employeeID)
    const next = await add({})
    expect(next.status).toBe(200)
    expect((await db.user.findByPk(next.body.data.id)).employeeID).not.toBe(holder.employeeID)

    jest.restoreAllMocks()
    await holder.destroy()
    drawFirst(holder.employeeID)
    expect((await add({})).status).toBe(200)
  })

  test('typing the number of a deleted employee is refused, not an error', async () => {
    const holder = await db.user.findByPk((await add({})).body.data.id)
    await holder.destroy()
    expect((await add({ employeeId: holder.employeeID })).status).toBe(409)
  })

  test('the number suggested by the form is free', async () => {
    const holder = await db.user.findByPk((await add({})).body.data.id)
    drawFirst(holder.employeeID)
    const res = await call('get', '/auth/generate-employee-id', ownerToken)
    expect(res.status).toBe(200)
    expect(JSON.stringify(res.body)).not.toContain(holder.employeeID)
  })
})

describe('an owner manages the staff of every outlet of the business', () => {
  let id
  beforeAll(async () => { id = (await add({ store: branch.id })).body.data.id })

  test('lists, opens and edits branch staff without moving them', async () => {
    const list = await call('get', `/employee/get-employee?store=${branch.id}`, ownerToken)
    expect(list.status).toBe(200)
    expect(list.body.data.map((e) => e.id)).toEqual([id])
    expect((await call('get', `/employee/get-employee/${id}`, ownerToken)).status).toBe(200)

    const edit = await call('put', '/employee/edit-employee', ownerToken).send({ id, fullName: 'Nama Baru' })
    expect(edit.status).toBe(200)
    const row = await db.user.findByPk(id)
    expect([row.fullName, row.store]).toEqual(['Nama Baru', branch.id])
  })

  test('another business stays closed', async () => {
    const stranger = await db.user.create({ userName: unique('str'), password: 'Rahasia123!', fullName: 'Orang Lain', userType: 'user', roleType: 'user', status: 'active', store: foreign.id })
    expect((await call('get', `/employee/get-employee?store=${foreign.id}`, ownerToken)).status).toBe(403)
    expect((await call('get', `/employee/get-employee/${stranger.id}`, ownerToken)).status).toBe(404)
    expect((await call('put', '/employee/edit-employee', ownerToken).send({ id: stranger.id, fullName: 'x' })).status).toBe(404)
    expect((await call('delete', `/employee/delete-employee/${stranger.id}`, ownerToken)).status).toBe(404)
  })

  test('an outlet admin still sees its own outlet only', async () => {
    expect((await call('get', `/employee/get-employee?store=${branch.id}`, adminToken)).status).toBe(403)
    expect((await call('get', `/employee/get-employee/${id}`, adminToken)).status).toBe(404)
  })

  test('a super_admin of the outlet who is not the owner keeps its own outlet only', async () => {
    const manager = await makeUser('manager', 'super_admin', main.id)
    const token = await signSessionToken({ id: manager.id, roleType: 'super_admin', store: main.id }, JWT_SECRET)
    expect((await call('get', `/employee/get-employee?store=${branch.id}`, token)).status).toBe(403)
    expect((await call('get', `/employee/get-employee/${id}`, token)).status).toBe(404)
  })

  test('deletes branch staff', async () => {
    expect((await call('delete', `/employee/delete-employee/${id}`, ownerToken)).status).toBe(200)
    expect(await db.user.findByPk(id)).toBeNull()
  })
})

describe('userType "kasir" or "admin" without a roleId', () => {
  test('a cashier gets a working cashier role, shared within the outlet', async () => {
    const a = await add({ userType: 'kasir', store: branch.id })
    const b = await add({ userType: 'kasir', store: branch.id })
    expect([a.status, b.status]).toEqual([200, 200])
    const [ra, rb] = await Promise.all([a, b].map((r) => db.user.findByPk(r.body.data.id)))
    expect(ra.roleType).toBe('kasir')
    expect(rb.roleId).toBe(ra.roleId)
    const role = await db.role.findByPk(ra.roleId)
    expect([role.roleType, role.store]).toEqual(['kasir', branch.id])
    expect(role.accessMenu.map((m) => m.menu)).toEqual(expect.arrayContaining(['/home', '/cash-register/current', '/my-shift', '/my-overtime']))
  })

  test('changing the type changes the role; re-saving the same type keeps a custom role', async () => {
    const custom = await db.role.create({ name: unique('role'), roleType: 'kasir', store: main.id, status: 'active', accessMenu: [] })
    const id = (await add({ roleId: custom.id })).body.data.id
    const save = (body) => call('put', '/employee/edit-employee', ownerToken).send({ id, ...body })
    expect((await save({ userType: 'kasir' })).status).toBe(200)
    expect((await db.user.findByPk(id)).roleId).toBe(custom.id)
    expect((await save({ userType: 'admin' })).status).toBe(200)
    expect((await db.user.findByPk(id)).roleType).toBe('admin')
    expect((await save({ userType: 'user' })).status).toBe(200)
    const staff = await db.user.findByPk(id)
    expect(staff.roleType).toBe('user')
    expect(staff.roleId).not.toBe(custom.id)
  })
})
