'use strict'

const bcrypt = require('bcrypt')
const { seedPassword } = require('../../utils/seedCredential')

// Platform team (owner, 2026-12-19; michael added the same day): the people who run the Platform Admin
// console. They are NOT global super_admin accounts — BR-ORG-006 keeps exactly
// one (`super_admin`). Each is an ordinary account (roleType `user`, no store,
// so legacy routes give it nothing) plus an ACTIVE `platform_admin` grant,
// which is what makes it a platform admin (utils/authContext.js).
//
// Password per account: SEED_PLATFORM_<NAME>_PASSWORD, else the shared
// SEED_PLATFORM_TEAM_PASSWORD, else a random one nobody knows (DR-06).
// Idempotent: an existing account keeps its password; a missing or revoked
// grant is (re)activated.
const PLATFORM_TEAM = Object.freeze([
  { userName: 'teddy', fullName: 'Teddy' },
  { userName: 'angga', fullName: 'Angga' },
  { userName: 'luthfi', fullName: 'Luthfi' },
  { userName: 'surya', fullName: 'Surya' },
  { userName: 'febi', fullName: 'Febi' },
  // Owner, 2026-12-19: sixth console account.
  { userName: 'michael', fullName: 'Michael' }
])

const passwordEnvFor = (userName) => {
  const own = `SEED_PLATFORM_${userName.toUpperCase()}_PASSWORD`
  return process.env[own] ? own : 'SEED_PLATFORM_TEAM_PASSWORD'
}

async function seedPlatformTeam(queryInterface, Sequelize, { team = PLATFORM_TEAM } = {}) {
  const q = (sql, replacements) =>
    queryInterface.sequelize.query(sql, { replacements, type: Sequelize.QueryTypes.SELECT })

  const [staffRole] = await q(`SELECT id FROM role WHERE "roleType" = 'user' ORDER BY id ASC LIMIT 1`)
  const now = new Date()
  const result = { created: [], granted: [], skipped: [] }

  for (const member of team) {
    let [user] = await q(
      `SELECT id, "roleType", "deletedAt" FROM "user" WHERE "userName" = :userName LIMIT 1`,
      { userName: member.userName }
    )
    // An old account under the same name (e.g. a retired legacy super_admin
    // from 20260618000004) is left alone: never revive or regrant it here.
    // scripts/reset-data.js starts from an empty user table instead.
    if (user && (user.deletedAt != null || user.roleType === 'super_admin')) {
      result.skipped.push(member.userName)
      continue
    }
    if (!user) {
      const hash = await bcrypt.hash(seedPassword(passwordEnvFor(member.userName)).password, 10)
      await queryInterface.bulkInsert('user', [
        {
          userName: member.userName,
          fullName: member.fullName,
          password: hash,
          roleType: 'user',
          roleId: staffRole ? staffRole.id : null,
          userType: 'platform_admin',
          store: null,
          status: 'active',
          createdAt: now,
          updatedAt: now
        }
      ])
      ;[user] = await q(`SELECT id FROM "user" WHERE "userName" = :userName LIMIT 1`, {
        userName: member.userName
      })
      result.created.push(member.userName)
    }

    // One row per user (uq_platform_admin_user, soft-deleted rows included):
    // re-grant by status, never a second insert.
    const [grant] = await q(
      `SELECT id, status, "deletedAt" FROM platform_admin WHERE "userId" = :userId LIMIT 1`,
      { userId: user.id }
    )
    if (!grant) {
      await queryInterface.bulkInsert('platform_admin', [
        { userId: user.id, grantedBy: null, status: 'ACTIVE', createdAt: now, updatedAt: now }
      ])
      result.granted.push(member.userName)
    } else if (grant.status !== 'ACTIVE' || grant.deletedAt != null) {
      await queryInterface.sequelize.query(
        `UPDATE platform_admin SET status = 'ACTIVE', "deletedAt" = NULL, "updatedAt" = :now WHERE id = :id`,
        { replacements: { now, id: grant.id } }
      )
      result.granted.push(member.userName)
    }
  }

  console.log(
    `Platform team: created [${result.created.join(', ')}], granted [${result.granted.join(', ')}]` +
      (result.skipped.length ? `, SKIPPED (old account with that name) [${result.skipped.join(', ')}]` : '')
  )
  return result
}

module.exports = {
  PLATFORM_TEAM,
  seedPlatformTeam,
  up: (queryInterface, Sequelize) => seedPlatformTeam(queryInterface, Sequelize),
  down: async (queryInterface) => {
    const userNames = PLATFORM_TEAM.map((m) => m.userName)
    await queryInterface.sequelize.query(
      `DELETE FROM platform_admin WHERE "userId" IN (SELECT id FROM "user" WHERE "userName" IN (:userNames))`,
      { replacements: { userNames } }
    )
    await queryInterface.bulkDelete('user', { userName: userNames }, {})
  }
}
