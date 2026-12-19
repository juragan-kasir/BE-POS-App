const envFile =
  process.env.NODE_ENV === 'production'
    ? __dirname + '/../.env.production'
    : __dirname + '/../.env'
require('dotenv').config({ path: envFile })

// Empty a database back to "seed only" (owner, 2026-12-19): every table is
// truncated except the migration ledger and region reference data, then all
// db/seeders run again (roles, global super_admin, default payment types and
// taxes, the platform team with its platform_admin grants, ...).
//
//   1. dry run (prints target + row counts, changes nothing):
//        node scripts/reset-data.js --force
//   2. execute (type the exact host and database shown by the dry run):
//        node scripts/reset-data.js --force --confirm-host=<host> --confirm-db=<db> [--backup=<file>]
//
// A remote/production-like target (NODE_ENV=production, Neon) additionally
// needs ALLOW_DESTRUCTIVE_SYNC=I_UNDERSTAND_THIS_WIPES_PROD and an existing,
// non-empty --backup file. Seed passwords must be set before executing:
// SEED_SUPER_ADMIN_PASSWORD and SEED_PLATFORM_TEAM_PASSWORD (or one
// SEED_PLATFORM_<NAME>_PASSWORD per platform team account).

// Phase 30F-1: default-deny guard BEFORE db/models is required and before
// any TRUNCATE/DELETE. Resolves safe identity from config (no connection).
const guard = require('./destructive-guard')
const plan = require('./reset-data-plan')

let guardHost
let guardDatabase
let productionLike = false
{
  const nodeEnv = process.env.NODE_ENV
  try {
    const allConfigs = require('../config/config.js')
    const cfg = (nodeEnv && allConfigs[nodeEnv]) || allConfigs.development
    guardHost = cfg && cfg.host
    guardDatabase = cfg && cfg.database
  } catch {
    guardHost = undefined
    guardDatabase = undefined
  }
  try {
    const verdict = guard.assertDestructiveAllowed({
      operation: 'scripts/reset-data.js truncate + reseed',
      nodeEnv,
      host: guardHost,
      database: guardDatabase,
      allowVar: process.env.ALLOW_DESTRUCTIVE_SYNC,
      hasForceFlag: guard.parseForceFlag(process.argv)
    })
    productionLike = verdict.productionLike
  } catch (err) {
    console.error(err.message)
    console.error(
      'Refusing data reset. ' +
        'Local dev workflow: NODE_ENV=development node scripts/reset-data.js --force. ' +
        'Remote targets are default-deny.'
    )
    process.exit(1)
  }
}

const argv = process.argv
const decision = plan.checkConfirmation({
  host: guardHost,
  database: guardDatabase,
  confirmHost: plan.argValue(argv, 'confirm-host'),
  confirmDb: plan.argValue(argv, 'confirm-db')
})
if (!decision.execute && decision.reason !== 'dry-run') {
  console.error(`Refusing data reset: ${decision.reason}`)
  process.exit(1)
}
if (decision.execute) {
  const missing = plan.missingSeedPasswords(process.env)
  if (missing.length) {
    console.error(`Refusing data reset: set ${missing.join(', ')} (at least 12 characters) first`)
    process.exit(1)
  }
  const backup = plan.backupProblem({ productionLike, backupPath: plan.argValue(argv, 'backup') })
  if (backup) {
    console.error(`Refusing data reset: ${backup}`)
    process.exit(1)
  }
}

const fs = require('fs')
const path = require('path')
const db = require('../db/models')

db.sequelize.options.logging = false

const countRows = async (tables) => {
  const counts = {}
  for (const table of tables) {
    const [[row]] = await db.sequelize.query(`SELECT COUNT(*)::int AS n FROM "${table}"`)
    counts[table] = row.n
  }
  return counts
}

const runSeeders = async () => {
  const dir = path.join(__dirname, '..', 'db', 'seeders')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
  const queryInterface = db.sequelize.getQueryInterface()
  for (const file of files) {
    console.log(`🌱 ${file}`)
    await require(path.join(dir, file)).up(queryInterface, db.Sequelize)
  }
}

async function resetData() {
  console.log(`🎯 Target: host=${guardHost} db=${guardDatabase} (${productionLike ? 'REMOTE' : 'local'})`)
  try {
    await db.sequelize.authenticate()
    const [results] = await db.sequelize.query(
      `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    )
    const { keep, truncate } = plan.planTables(results.map((r) => r.tablename))
    const before = await countRows(truncate)
    const nonEmpty = Object.entries(before).filter(([, n]) => n > 0)

    console.log(`🔒 Kept as is: ${keep.join(', ')}`)
    console.log(`🗑️  ${truncate.length} tables emptied, ${nonEmpty.length} hold rows now:`)
    for (const [table, n] of nonEmpty) console.log(`   ${table}: ${n}`)

    if (!decision.execute) {
      console.log('\nDRY RUN — nothing deleted. To execute, add:')
      console.log(`  --confirm-host=${guardHost} --confirm-db=${guardDatabase}` + (productionLike ? ' --backup=<file>' : ''))
      return
    }

    await db.sequelize.transaction(async (t) => {
      if (truncate.length) {
        // auditLog is append-only (20261023000001-harden-audit-log); its
        // triggers allow maintenance only for this transaction's session.
        await db.sequelize.query(`SET LOCAL app.audit_maintenance = 'on'`, { transaction: t })
        await db.sequelize.query(
          `TRUNCATE TABLE ${truncate.map((x) => `"${x}"`).join(', ')} RESTART IDENTITY CASCADE`,
          { transaction: t }
        )
      }
    })
    console.log('\n✅ Tables emptied. Running seeders...')
    await runSeeders()

    const after = await countRows(truncate)
    console.log('\n✅ Reset done. Rows now (seed only):')
    for (const [table, n] of Object.entries(after).filter(([, x]) => x > 0)) {
      console.log(`   ${table}: ${n}`)
    }
    const [users] = await db.sequelize.query(
      `SELECT u."userName", u."roleType", (pa.id IS NOT NULL) AS "platformAdmin"
         FROM "user" u LEFT JOIN platform_admin pa ON pa."userId" = u.id AND pa.status = 'ACTIVE'
        ORDER BY u.id`
    )
    console.log('👤 Accounts:')
    for (const u of users) console.log(`   ${u.userName} (${u.roleType}${u.platformAdmin ? ', platform admin' : ''})`)
  } catch (error) {
    console.error('\n❌ Reset failed:', error.message)
    process.exitCode = 1
  } finally {
    await db.sequelize.close()
  }
}

resetData()
