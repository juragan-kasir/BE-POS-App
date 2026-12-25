process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// An owner with several outlets is a store-bound super_admin. The shift form
// offers every outlet, but the server only accepted the owner's home outlet,
// so a branch could have no shift and therefore no overtime.
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const TAG = 'SHIFT_BRANCH'
let home, branch, foreign, foreignTenant, owner, staffHome, staffBranch, staffForeign, token

const user = (name, store, extra = {}) =>
  db.user.create({ userName: `${TAG}_${name}`, email: `${TAG}_${name}@example.test`, fullName: name, userType: 'user', roleType: 'user', status: 'active', store, ...extra })
const as = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`)
const body = (extra) => ({ nama_shift: 'Sore', jam_mulai: '15:00', jam_selesai: '21:00', tanggal_mulai: '2030-01-01', karyawan: [], status: 'active', ...extra })

beforeAll(async () => {
  home = await db.location.create(await withTestTenant({ name: `${TAG}_HOME`, status: 'active' }))
  branch = await db.location.create(await withTestTenant({ name: `${TAG}_BRANCH`, status: 'active' }))
  foreignTenant = await db.tenant.create({ code: `sb-${process.pid}-${Date.now().toString(36)}`, name: TAG, status: 'active' })
  foreign = await db.location.create({ name: `${TAG}_FOREIGN`, status: 'active', tenantId: foreignTenant.id })
  owner = await user('owner', home.id, { roleType: 'super_admin', userType: 'admin' })
  staffHome = await user('home', home.id)
  staffBranch = await user('branch', branch.id)
  staffForeign = await user('foreign', foreign.id)
  token = await signSessionToken({ id: owner.id, userName: owner.userName, roleType: 'super_admin', store: home.id }, JWT_SECRET)
})

const stores = () => [home, branch, foreign].map((s) => s.id)
afterEach(async () => {
  await db.user.update({ shift: null }, { where: { store: stores() } })
  await db.shift.destroy({ where: { store: stores() }, force: true })
})
afterAll(async () => {
  await db.user.destroy({ where: { store: stores() }, force: true })
  await db.location.destroy({ where: { id: stores() }, force: true })
  await db.tenant.destroy({ where: { id: foreignTenant.id }, force: true })
})

test('creates, lists, reads, edits and deletes a shift of another outlet', async () => {
  const made = await as('post', '/shift/add-new-shift').send(body({ store: [branch.id], karyawan: [staffBranch.id] }))
  expect(made.status).toBe(200)
  expect(made.body.data).toMatchObject({ store: branch.id, karyawan: [staffBranch.id] })
  const id = made.body.data.id

  for (const query of [`?store=${branch.id}`, '', '?store=']) {
    const list = await as('get', `/shift/get-shift${query}`)
    expect(list.body.data.map((s) => s.id)).toContain(id)
  }
  const other = await as('get', `/shift/get-shift?store=${home.id}`)
  expect(other.body.data.map((s) => s.id)).not.toContain(id)
  expect((await as('get', `/shift/dropdown?store=${branch.id}`)).body.data.map((s) => s.id)).toEqual([id])
  expect((await as('get', `/shift/get-shift/${id}`)).status).toBe(200)

  // Without a store the shift stays at its own outlet.
  const edited = await as('put', `/shift/edit-shift/${id}`).send({ id, nama_shift: 'Malam', jam_mulai: '16:00', jam_selesai: '22:00' })
  expect(edited.status).toBe(200)
  expect(edited.body.data).toMatchObject({ nama_shift: 'Malam', store: branch.id, karyawan: [staffBranch.id] })

  expect((await as('delete', `/shift/delete-shift/${id}`)).status).toBe(200)
})

test('one form for two outlets gives each outlet its own members', async () => {
  const res = await as('post', '/shift/add-new-shift').send(body({ store: [home.id, branch.id], karyawan: [staffHome.id, staffBranch.id] }))
  expect(res.status).toBe(200)
  const members = Object.fromEntries(res.body.data.map((s) => [s.store, s.karyawan]))
  expect(members).toEqual({ [home.id]: [staffHome.id], [branch.id]: [staffBranch.id] })
  expect((await db.user.findByPk(staffBranch.id)).shift).toBe(res.body.data.find((s) => s.store === branch.id).id)
})

test('extending a shift to a second outlet splits the members too', async () => {
  const { id } = (await as('post', '/shift/add-new-shift').send(body({ karyawan: [staffHome.id] }))).body.data
  const res = await as('put', `/shift/edit-shift/${id}`).send(body({ id, store: [home.id, branch.id], karyawan: [staffHome.id, staffBranch.id] }))
  expect(res.status).toBe(200)
  expect(Object.fromEntries(res.body.data.map((s) => [s.store, s.karyawan]))).toEqual({ [home.id]: [staffHome.id], [branch.id]: [staffBranch.id] })
})

test('without a store the shift goes to the home outlet', async () => {
  const res = await as('post', '/shift/add-new-shift').send(body({}))
  expect(res.body.data.store).toBe(home.id)
})

test("another business's outlet, shift and staff stay out of reach", async () => {
  for (const store of [[foreign.id], [home.id, foreign.id]]) {
    expect((await as('post', '/shift/add-new-shift').send(body({ store }))).status).toBe(403)
  }
  for (const store of [[home.id], [home.id, branch.id]]) {
    expect((await as('post', '/shift/add-new-shift').send(body({ store, karyawan: [staffForeign.id] }))).status).toBe(403)
  }
  const alien = await db.shift.create({ name: 'Alien', startTime: '08:00', endTime: '16:00', karyawan: [], status: 'active', store: foreign.id })
  expect((await as('get', `/shift/get-shift/${alien.id}`)).status).toBe(404)
  expect((await as('put', `/shift/edit-shift/${alien.id}`).send(body({ id: alien.id }))).status).toBe(404)
  expect((await as('delete', `/shift/delete-shift/${alien.id}`)).status).toBe(404)
  expect((await as('get', '/shift/get-shift')).body.data.map((s) => s.id)).not.toContain(alien.id)
  expect((await as('get', `/shift/get-shift?store=${foreign.id}`)).status).toBe(403)
})
