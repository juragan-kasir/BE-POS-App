'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// RV6-16 / VC-01 G4: GET /platform/audit — cross-tenant audit list for the
// Console, matching PlatformAuditList ({ items, page, pageSize, total }).
const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const created = { users: [], tenants: [], keys: [], auditIds: [] }
const REASON = 'Uji audit platform lintas tenant'

const mkUser = async (roleType, store = null) => {
  const user = await db.user.create({
    userName: `rv616_${uniq()}`,
    email: `rv616_${uniq()}@test.com`,
    roleType,
    userType: 'admin',
    store,
    status: 'active'
  })
  created.users.push(user.id)
  return user
}
const tokenFor = (user) =>
  signSessionToken({ id: user.id, userName: user.userName, roleType: user.roleType, store: user.store }, JWT_SECRET)

let platformUser
let platformToken

beforeEach(async () => {
  platformUser = await mkUser('super_admin', null)
  platformToken = await tokenFor(platformUser)
})

afterAll(async () => {
  const auditIds = created.auditIds
  if (created.keys.length) {
    await db.provisioningIdempotency.destroy({ where: { idempotencyKey: created.keys }, force: true })
  }
  if (created.tenants.length) {
    await db.auditLog.destroy({ where: { tenantId: created.tenants }, force: true, __auditMaintenance: true })
    await db.tenant.update({ ownerId: null }, { where: { id: created.tenants } })
  }
  if (auditIds.length) {
    await db.auditLog.destroy({ where: { id: auditIds }, force: true, __auditMaintenance: true })
  }
  await db.tenantMembership.destroy({ where: { userId: created.users }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: created.users } })
  await db.user.destroy({ where: { id: created.users }, force: true })
  if (created.tenants.length) await db.location.destroy({ where: { tenantId: created.tenants }, force: true })
  if (created.tenants.length) await db.tenant.destroy({ where: { id: created.tenants } })
  await db.sequelize.close()
})

const provision = async () => {
  const key = `rv616-${uniq()}`
  created.keys.push(key)
  const res = await request(app)
    .post('/platform/tenants/provision')
    .set('Authorization', `Bearer ${platformToken}`)
    .set('Idempotency-Key', key)
    .send({
      businessType: 'retail',
      tenant: { code: `rv616-${uniq()}`.toLowerCase(), name: 'Usaha RV616' },
      outlet: {
        name: 'Outlet RV616',
        address: 'Jl. RV616',
        timezone: 'Asia/Jakarta',
        openTime: '08:00',
        closeTime: '22:00'
      },
      owner: {
        fullName: 'Owner RV616',
        userName: `rv616_own_${uniq()}`
      }
    })
  expect(res.status).toBe(201)
  created.tenants.push(res.body.tenant.id)
  created.users.push(res.body.owner.id)
  return res.body
}

const addAudit = async (tenantId, overrides = {}) => {
  const row = await db.auditLog.create({
    tenantId,
    userName: 'operator_a',
    action: 'suspend',
    entity: 'tenant',
    entityId: tenantId,
    reason: REASON,
    result: 'SUCCESS',
    source: 'platform-console',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    updatedAt: new Date('2026-12-10T10:00:00.000Z'),
    ...overrides
  })
  created.auditIds.push(row.id)
  return row
}

const as = (path, token = platformToken) =>
  request(app).get(path).set('Authorization', `Bearer ${token}`)

test('daftar audit lintas tenant: urut terbaru, bentuk PlatformAuditList, tanpa field internal', async () => {
  const a = await provision()
  const b = await provision()
  const first = await addAudit(a.tenant.id, {
    userName: 'operator_a',
    action: 'suspend',
    reason: 'Suspend tenant A',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    updatedAt: new Date('2026-12-10T10:00:00.000Z')
  })
  const second = await addAudit(b.tenant.id, {
    userName: 'operator_b',
    action: 'reset_pin',
    reason: 'Reset PIN tenant B',
    createdAt: new Date('2026-12-11T10:00:00.000Z'),
    updatedAt: new Date('2026-12-11T10:00:00.000Z')
  })
  const third = await addAudit(a.tenant.id, {
    userName: 'operator_c',
    action: 'reactivate',
    reason: 'Aktifkan tenant A',
    createdAt: new Date('2026-12-12T10:00:00.000Z'),
    updatedAt: new Date('2026-12-12T10:00:00.000Z')
  })
  await addAudit(null, { userName: 'global_actor', action: 'create', tenantId: null })

  const res = await as('/platform/audit?action=suspend&pageSize=10')
  expect(res.status).toBe(200)
  expect(res.body).toEqual({
    items: [
      {
        id: first.id,
        at: '2026-12-10T10:00:00.000Z',
        actor: 'operator_a',
        action: 'suspend',
        reason: 'Suspend tenant A',
        result: 'SUCCESS',
        tenantId: a.tenant.id,
        tenantCode: a.tenant.code,
        tenantName: a.tenant.name,
        by: 'platform',
        object: { type: 'tenant', id: a.tenant.id, name: null },
        changes: []
      }
    ],
    page: 1,
    pageSize: 10,
    total: 1
  })

  const all = await as('/platform/audit?pageSize=100')
  expect(all.status).toBe(200)
  const keys = all.body.items.map((item) => item.id)
  expect(keys.indexOf(third.id)).toBeLessThan(keys.indexOf(second.id))
  expect(keys.indexOf(second.id)).toBeLessThan(keys.indexOf(first.id))
  expect(all.body.items.some((item) => item.actor === 'global_actor')).toBe(false)
  expect(all.body.items.every((item) => item.tenantId != null && item.tenantCode && item.tenantName)).toBe(true)
  for (const item of all.body.items) {
    expect(Object.keys(item).sort()).toEqual(
      ['action', 'actor', 'at', 'by', 'changes', 'id', 'object', 'reason', 'result', 'tenantCode', 'tenantId', 'tenantName'].sort()
    )
  }
  expect(JSON.stringify(all.body)).not.toContain('oldValues')
  expect(JSON.stringify(all.body)).not.toContain('newValues')
})

test('filter tenantId, actor (sebagian, case-insensitive), action, from/to, dan paginasi', async () => {
  const a = await provision()
  const b = await provision()
  const a1 = await addAudit(a.tenant.id, {
    userName: 't2_operator_a',
    action: 't2_suspend',
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z')
  })
  const a2 = await addAudit(a.tenant.id, {
    userName: 't2_operator_b',
    action: 't2_reset_pin',
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    updatedAt: new Date('2026-12-10T00:00:00.000Z')
  })
  const b1 = await addAudit(b.tenant.id, {
    userName: 't2_operator_a',
    action: 't2_suspend',
    createdAt: new Date('2026-12-10T00:00:00.000Z'),
    updatedAt: new Date('2026-12-10T00:00:00.000Z')
  })

  const byTenant = await as(`/platform/audit?tenantId=${a.tenant.id}&actor=T2_OPERATOR&pageSize=100`)
  expect(byTenant.status).toBe(200)
  expect(byTenant.body.items.map((i) => i.id)).toEqual([a2.id, a1.id])
  expect(byTenant.body.total).toBe(2)

  const onlyTenant = await as(`/platform/audit?tenantId=${a.tenant.id}&pageSize=100`)
  expect(onlyTenant.status).toBe(200)
  expect(onlyTenant.body.items.every((i) => i.tenantId === a.tenant.id)).toBe(true)
  expect(onlyTenant.body.items.some((i) => i.id === b1.id)).toBe(false)

  const byActor = await as('/platform/audit?actor=T2_OPERATOR_A&pageSize=100')
  expect(byActor.status).toBe(200)
  expect(byActor.body.items.map((i) => i.id)).toEqual([b1.id, a1.id])

  const actorRow = await addAudit(a.tenant.id, { userId: 123456, userName: 'actor_by_id', action: 't2_actor_id' })
  const byActorId = await as('/platform/audit?actorId=123456&pageSize=100')
  expect(byActorId.status).toBe(200)
  expect(byActorId.body.items.map((i) => i.id)).toEqual([actorRow.id])

  const badActorId = await as('/platform/audit?actorId=abc')
  expect(badActorId.status).toBe(400)
  expect(badActorId.body.details.issues[0].path).toBe('actorId')

  const byAction = await as('/platform/audit?action=t2_reset_pin&pageSize=100')
  expect(byAction.status).toBe(200)
  expect(byAction.body.items.map((i) => i.id)).toEqual([a2.id])

  const byRange = await as(
    '/platform/audit?actor=T2_OPERATOR&from=2026-12-05T00:00:00.000Z&to=2026-12-10T23:59:59.999Z&pageSize=100'
  )
  expect(byRange.status).toBe(200)
  expect(byRange.body.items.map((i) => i.id).sort()).toEqual([a2.id, b1.id].sort())

  const paged = await as(`/platform/audit?tenantId=${a.tenant.id}&actor=T2_OPERATOR&page=2&pageSize=1`)
  expect(paged.status).toBe(200)
  expect(paged.body).toEqual({
    items: [expect.objectContaining({ id: a1.id })],
    page: 2,
    pageSize: 1,
    total: 2
  })

  const clamped = await as('/platform/audit?page=0&pageSize=500')
  expect(clamped.status).toBe(200)
  expect(clamped.body.page).toBe(1)
  expect(clamped.body.pageSize).toBe(100)
})

test('hanya platform admin: owner tenant dan tanpa token ditolak', async () => {
  const p = await provision()
  await addAudit(p.tenant.id)

  const owner = await db.user.findByPk(p.owner.id)
  const ownerToken = await tokenFor({ ...owner.toJSON(), roleType: 'tenant_admin' })
  const forbidden = await as('/platform/audit', ownerToken)
  expect(forbidden.status).toBe(403)

  const anon = await request(app).get('/platform/audit')
  expect(anon.status).toBe(401)
})

// QA FIND005 (2027-01-01): one search box for the actor and the tenant.
test('search mencari username aktor, nama usaha, dan kode tenant', async () => {
  const a = await provision()
  const b = await provision()
  const key = uniq()
  const name = `Laundry 100% ${key}`
  await db.tenant.update({ name }, { where: { id: a.tenant.id } })
  const actor = `petugas_${key}`
  const byTenant = await addAudit(a.tenant.id)
  const byActor = await addAudit(b.tenant.id, { userName: actor })

  const find = async (search, extra = '') => {
    const res = await as(
      `/platform/audit?pageSize=100&action=suspend${extra}&search=${encodeURIComponent(search)}`
    )
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(res.body.items.length)
    return res.body.items.map((i) => i.id).sort((x, y) => x - y)
  }
  expect(await find(name.toUpperCase())).toEqual([byTenant.id])
  expect(await find(a.tenant.code)).toEqual([byTenant.id])
  expect(await find(`@${actor}`)).toEqual([byActor.id])
  expect(await find(key)).toEqual([byTenant.id, byActor.id])
  expect(await find(key, `&tenantId=${b.tenant.id}`)).toEqual([byActor.id])
  // % and _ are ordinary characters here.
  expect(await find(`petugas%${key}`)).toEqual([])
})

// Console UI/UX audit P1 (2027-01-01): "Dibuat/Dihapus" said nothing about what.
test('aksi tim platform memuat objek dan nilai lama → baru', async () => {
  const t = await provision()
  const edit = await request(app)
    .patch(`/platform/tenants/${t.tenant.id}`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ name: 'Usaha Nama Baru', reason: 'Ganti nama usaha' })
  expect(edit.status).toBe(200)
  const link = await request(app)
    .post(`/platform/tenants/${t.tenant.id}/owners/${t.owner.id}/password-link`)
    .set('Authorization', `Bearer ${platformToken}`)
    .send({ reason: 'Owner lupa password' })
  expect(link.status).toBe(200)

  const { items } = (await as(`/platform/audit?tenantId=${t.tenant.id}&by=platform&pageSize=100`)).body
  expect(items.find((i) => i.action === 'update_tenant')).toMatchObject({
    by: 'platform',
    object: { type: 'tenant', id: t.tenant.id, name: 'Usaha Nama Baru' },
    changes: [{ field: 'name', from: 'Usaha RV616', to: 'Usaha Nama Baru' }]
  })
  expect(items.find((i) => i.action === 'password_link').object).toEqual({
    type: 'user',
    id: t.owner.id,
    name: t.owner.userName
  })
})

test('aksi tenant hanya memuat objeknya, bukan isi datanya', async () => {
  const t = await provision()
  const values = (extra) => ({ source: null, oldValues: null, ...extra })
  const product = await addAudit(t.tenant.id, values({
    action: 'create', entity: 'product', entityId: 7, newValues: { name: 'Es Teh', price: 5000 }
  }))
  const member = await addAudit(t.tenant.id, values({
    action: 'delete', entity: 'member', entityId: 8, oldValues: { name: 'Budi Pelanggan', phone: '0812999' }
  }))
  const res = await as(`/platform/audit?tenantId=${t.tenant.id}&by=tenant&pageSize=100`)
  expect(res.body.total).toBe(2)
  const byId = new Map(res.body.items.map((i) => [i.id, i]))
  expect(byId.get(product.id)).toMatchObject({
    by: 'tenant',
    object: { type: 'product', id: 7, name: 'Es Teh' },
    changes: null
  })
  expect(byId.get(member.id)).toMatchObject({ object: { type: 'member', id: 8, name: null }, changes: null })
  expect(JSON.stringify(res.body)).not.toMatch(/Budi|0812999|5000/)
  // The membership row written while the team registers a tenant is the team's.
  const team = await as(`/platform/audit?tenantId=${t.tenant.id}&by=platform&pageSize=100`)
  expect(team.body.items.map((i) => i.object.type)).toContain('membership')
  expect(team.body.items.every((i) => i.by === 'platform')).toBe(true)
  const wrong = await as('/platform/audit?by=siapa')
  expect(wrong.status).toBe(400)
})
