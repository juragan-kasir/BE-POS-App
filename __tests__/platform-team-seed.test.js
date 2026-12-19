'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'
delete process.env.AUTHZ_OWNER_V2

// Platform team seeder (owner, 2026-12-19): five console accounts that are
// platform admins through a platform_admin grant — never extra global
// super_admin accounts (BR-ORG-006).
const bcrypt = require('bcrypt')
const request = require('supertest')
const app = require('../api/index')
const db = require('../db/models')
const seeder = require('../db/seeders/20261219000001-platform-team')
const { resolveAuthorizationContext } = require('../utils/authContext')

const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const team = [
  { userName: `pt_a_${uniq}`, fullName: 'PT A' },
  { userName: `pt_b_${uniq}`, fullName: 'PT B' }
]
const userNames = team.map((m) => m.userName)
const qi = () => db.sequelize.getQueryInterface()
const PASSWORD = 'PlatformTeam#2026'

beforeAll(() => {
  process.env.SEED_PLATFORM_TEAM_PASSWORD = PASSWORD
})

afterAll(async () => {
  delete process.env.SEED_PLATFORM_TEAM_PASSWORD
  const users = await db.user.findAll({ where: { userName: userNames }, paranoid: false })
  const ids = users.map((u) => u.id)
  await db.platformAdmin.destroy({ where: { userId: ids }, force: true })
  await db.authorizationContextSession.destroy({ where: { userId: ids } })
  await db.user.destroy({ where: { id: ids }, force: true })
  await db.sequelize.close()
})

test('the seeded team is the six console accounts', () => {
  expect(seeder.PLATFORM_TEAM.map((m) => m.userName)).toEqual(['teddy', 'angga', 'luthfi', 'surya', 'febi', 'michael'])
})

test('creates ordinary accounts with an ACTIVE grant, never a global super_admin', async () => {
  const result = await seeder.seedPlatformTeam(qi(), db.Sequelize, { team })
  expect(result.created).toEqual(userNames)
  expect(result.granted).toEqual(userNames)

  for (const userName of userNames) {
    const user = await db.user.findOne({ where: { userName }, attributes: { include: ['password'] } })
    expect(user.roleType).toBe('user')
    expect(user.store).toBeNull()
    expect(user.status).toBe('active')
    expect(await bcrypt.compare(PASSWORD, user.password)).toBe(true)
    const grant = await db.platformAdmin.findOne({ where: { userId: user.id } })
    expect(grant.status).toBe('ACTIVE')

    const ctx = await resolveAuthorizationContext(db, { userId: user.id })
    expect(ctx.isPlatformAdmin).toBe(true)
    expect(ctx.legacySuperAdminScope).toBeNull()
  }
})

test('is idempotent and re-activates a revoked grant', async () => {
  const user = await db.user.findOne({ where: { userName: userNames[0] } })
  await db.platformAdmin.update({ status: 'REVOKED' }, { where: { userId: user.id } })

  const result = await seeder.seedPlatformTeam(qi(), db.Sequelize, { team })
  expect(result.created).toEqual([])
  expect(result.granted).toEqual([userNames[0]])
  expect(await db.user.count({ where: { userName: userNames } })).toBe(2)
  expect(await db.platformAdmin.count({ where: { userId: user.id } })).toBe(1)
  expect((await db.platformAdmin.findOne({ where: { userId: user.id } })).status).toBe('ACTIVE')
})

test('leaves a retired account with the same name alone', async () => {
  // e.g. angga/surya: legacy super_admin rows retired by the one-global-SA
  // migration. Never revived or granted (a live global super_admin is not
  // created here: it would race the singleton suite).
  const name = `pt_old_${uniq}`
  userNames.push(name)
  const old = await db.user.create({ userName: name, roleType: 'user', status: 'inactive', store: null })
  await old.destroy()

  const result = await seeder.seedPlatformTeam(qi(), db.Sequelize, { team: [{ userName: name, fullName: 'Old' }] })
  expect(result.skipped).toEqual([name])
  expect(result.created).toEqual([])
  expect(await db.platformAdmin.count({ where: { userId: old.id } })).toBe(0)
})

test('a seeded account logs in and the console sees a platform admin', async () => {
  const login = await request(app).post('/auth/login').send({ userName: userNames[1], password: PASSWORD })
  expect(login.status).toBe(200)
  const token = login.body?.data?.token || login.body?.token
  expect(token).toBeTruthy()

  const context = await request(app).get('/auth/context').set('Authorization', `Bearer ${token}`)
  expect(context.status).toBe(200)
  expect(context.body.data.context.isPlatformAdmin).toBe(true)

  const tenants = await request(app).get('/platform/tenants').set('Authorization', `Bearer ${token}`)
  expect(tenants.status).toBe(200)
})
