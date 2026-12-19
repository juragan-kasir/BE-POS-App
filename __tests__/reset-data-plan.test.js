'use strict'

const plan = require('../scripts/reset-data-plan')
const { PLATFORM_TEAM } = require('../db/seeders/20261219000001-platform-team')

describe('reset-data plan', () => {
  test('empties every table except the migration ledger and region data', () => {
    const { keep, truncate } = plan.planTables(['SequelizeMeta', 'region', 'user', 'role', 'tenant', 'order', 'platform_admin'])
    expect(keep).toEqual(['SequelizeMeta', 'region'])
    expect(truncate).toEqual(['user', 'role', 'tenant', 'order', 'platform_admin'])
  })

  test('no confirmation = dry run; a wrong host or db refuses', () => {
    const target = { host: 'ep-uat.neon.tech', database: 'neondb' }
    expect(plan.checkConfirmation({ ...target, confirmHost: null, confirmDb: null })).toEqual({ execute: false, reason: 'dry-run' })
    expect(plan.checkConfirmation({ ...target, confirmHost: 'ep-prod.neon.tech', confirmDb: 'neondb' }).execute).toBe(false)
    expect(plan.checkConfirmation({ ...target, confirmHost: 'ep-uat.neon.tech', confirmDb: null }).execute).toBe(false)
    expect(plan.checkConfirmation({ ...target, confirmHost: 'ep-uat.neon.tech', confirmDb: 'neondb' }).execute).toBe(true)
  })

  test('reads --name=value arguments', () => {
    expect(plan.argValue(['--force', '--confirm-db=neondb'], 'confirm-db')).toBe('neondb')
    expect(plan.argValue(['--force'], 'confirm-db')).toBeNull()
  })

  test('refuses to execute without chosen seed passwords', () => {
    expect(plan.missingSeedPasswords({})).toHaveLength(7)
    expect(plan.missingSeedPasswords({ SEED_SUPER_ADMIN_PASSWORD: 'x'.repeat(12), SEED_PLATFORM_TEAM_PASSWORD: 'short' })).toHaveLength(6)
    expect(plan.missingSeedPasswords({ SEED_SUPER_ADMIN_PASSWORD: 'x'.repeat(12), SEED_PLATFORM_TEAM_PASSWORD: 'y'.repeat(12) })).toEqual([])
    const perUser = { SEED_SUPER_ADMIN_PASSWORD: 'x'.repeat(12) }
    for (const n of plan.PLATFORM_TEAM_NAMES) perUser[`SEED_PLATFORM_${n.toUpperCase()}_PASSWORD`] = 'z'.repeat(12)
    expect(plan.missingSeedPasswords(perUser)).toEqual([])
  })

  test('a remote target needs a non-empty backup file', () => {
    const file = { isFile: () => true, size: 10 }
    expect(plan.backupProblem({ productionLike: false, backupPath: null })).toBeNull()
    expect(plan.backupProblem({ productionLike: true, backupPath: null })).toMatch(/--backup/)
    expect(plan.backupProblem({ productionLike: true, backupPath: '/x', statSync: () => { throw new Error('ENOENT') } })).toMatch(/not found/)
    expect(plan.backupProblem({ productionLike: true, backupPath: '/x', statSync: () => ({ ...file, size: 0 }) })).toMatch(/empty/)
    expect(plan.backupProblem({ productionLike: true, backupPath: '/x', statSync: () => file })).toBeNull()
  })

  test('password check covers exactly the seeded platform team', () => {
    expect(plan.PLATFORM_TEAM_NAMES).toEqual(PLATFORM_TEAM.map((m) => m.userName))
  })
})
