# Database backup and restore (G-08)

**Backup of record:** the GitHub Actions workflow `Database backup`
(`.github/workflows/db-backup.yml`), daily at 01:30 WIB plus "Run workflow" by
hand. Every run:

1. dumps the production database (`pg_dump` 17, custom format, no owners or
   privileges, so it restores into any role);
2. restores that dump into a throwaway Postgres 17 inside the job and checks
   it: same number of public tables and `SequelizeMeta` rows as production,
   every table's data loaded (`pg_restore --exit-on-error`);
3. encrypts the dump (AES-256, PBKDF2) and keeps it with a manifest as the
   artifact `db-backup-<run id>` for 14 days.

The job summary shows the counts. A red run means no verified backup that
day: open the summary, fix, re-run.

The in-process backup on the API host (`backupScheduler`, `/backup` page)
writes to the host's own disk. On Railway or Vercel that disk does not
survive a deploy, so do not rely on it.

## One-time setup (owner)

Repository → Settings → Secrets and variables → Actions → New secret:

| Secret | Value |
|---|---|
| `PROD_DATABASE_URL` | production `postgresql://…?sslmode=require` URL; a read-only role is enough |
| `BACKUP_PASSPHRASE` | 24+ random characters. Store a copy in the password manager: without it the artifacts cannot be decrypted |

The workflow must be on the default branch (`master`) to be scheduled. After
the secrets are set, run it once by hand and check the summary.

## Restore

1. Download the artifact (or from the run page):
   ```bash
   gh run list -R juragan-kasir/BE-POS-App --workflow db-backup.yml -L 5
   gh run download <run id> -R juragan-kasir/BE-POS-App -D ./restore
   ```
2. Check the file against the manifest and decrypt:
   ```bash
   cd restore/db-backup-<run id>
   shasum -a 256 production-*.dump.enc   # = "sha256" in the manifest
   export BACKUP_PASSPHRASE='…'
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE \
     -in production-<stamp>.dump.enc -out production.dump
   ```
3. Restore into an **empty** database, never over the live one. On Neon:
   create a branch or a new database, then:
   ```bash
   pg_restore --exit-on-error --no-owner --no-privileges \
     --dbname "postgresql://…/<empty database>?sslmode=require" production.dump
   psql "postgresql://…/<empty database>?sslmode=require" -c 'SELECT count(*) FROM "SequelizeMeta"'
   ```
   The count must equal `sequelizeMeta.source` in the manifest.
4. Point the API at the restored database only after checking it, then delete
   the plaintext `production.dump`.

Neon also keeps its own point-in-time history (restore window depends on the
plan). Use it for "undo the last hour"; use these artifacts for "the database
is gone" or "restore outside Neon".

## Local test of the script

```bash
docker run -d --rm --name restore-check -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=restore_check -p 55432:5432 postgres:17
SOURCE_DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/<dev db> \
RESTORE_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55432/restore_check \
BACKUP_PASSPHRASE='a-local-passphrase-of-24-chars+' OUT_DIR=/tmp/db-backup \
PG_BIN=/opt/homebrew/opt/postgresql@17/bin scripts/db-backup/dump-and-verify.sh
```
