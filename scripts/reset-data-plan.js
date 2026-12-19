'use strict'

// Pure decisions for scripts/reset-data.js (no DB connection, no models), so
// they are unit-tested without touching a database.
const fs = require('fs')
const { MIN_LENGTH } = require('../utils/seedCredential')

// Kept as they are: the migration ledger and the region reference data
// (thousands of rows, only ever written by its seeder). Everything else is
// emptied and then refilled by db/seeders, so "empty except seed" holds.
const KEEP_TABLES = Object.freeze(['SequelizeMeta', 'SequelizeData', 'region'])

const planTables = (allTables) => {
  const keep = allTables.filter((t) => KEEP_TABLES.includes(t))
  const truncate = allTables.filter((t) => !KEEP_TABLES.includes(t))
  return { keep, truncate }
}

const argValue = (argv, name) => {
  const prefix = `--${name}=`
  const hit = (argv || []).find((a) => typeof a === 'string' && a.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : null
}

// The operator must type the exact host and database it means to wipe: a
// wrong env file (e.g. production credentials instead of UAT) then stops
// here instead of emptying the wrong database.
const checkConfirmation = ({ host, database, confirmHost, confirmDb }) => {
  if (confirmHost == null && confirmDb == null) return { execute: false, reason: 'dry-run' }
  if (confirmHost !== host || confirmDb !== database) {
    return {
      execute: false,
      reason: `confirmation mismatch: target is host=${host} db=${database}`
    }
  }
  return { execute: true, reason: null }
}

const PLATFORM_TEAM_NAMES = ['teddy', 'angga', 'luthfi', 'surya', 'febi', 'michael']

// After a wipe nobody could log in with a random seed password, so refuse to
// start unless the operator chose them: the global super admin and every
// platform team account (own variable or the shared team one).
const missingSeedPasswords = (env) => {
  const ok = (name) => typeof env[name] === 'string' && env[name].length >= MIN_LENGTH
  const missing = []
  if (!ok('SEED_SUPER_ADMIN_PASSWORD')) missing.push('SEED_SUPER_ADMIN_PASSWORD')
  const teamShared = ok('SEED_PLATFORM_TEAM_PASSWORD')
  for (const name of PLATFORM_TEAM_NAMES) {
    const own = `SEED_PLATFORM_${name.toUpperCase()}_PASSWORD`
    if (!teamShared && !ok(own)) missing.push(`${own} (or SEED_PLATFORM_TEAM_PASSWORD)`)
  }
  return missing
}

// A remote (production-like) target needs a backup file that exists and is
// not empty, e.g. the output of scripts/db-backup/dump-and-verify.sh.
const backupProblem = ({ productionLike, backupPath, statSync = fs.statSync }) => {
  if (!productionLike) return null
  if (!backupPath) return 'missing --backup=<file> (remote database: back it up first)'
  try {
    const st = statSync(backupPath)
    if (!st.isFile() || st.size === 0) return `backup ${backupPath} is empty or not a file`
  } catch {
    return `backup ${backupPath} not found`
  }
  return null
}

module.exports = {
  KEEP_TABLES,
  PLATFORM_TEAM_NAMES,
  planTables,
  argValue,
  checkConfirmation,
  missingSeedPasswords,
  backupProblem
}
