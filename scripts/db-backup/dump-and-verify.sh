#!/usr/bin/env bash
# G-08 (DR-07, L-08): one verified, encrypted backup of a database.
#
#   1. pg_dump the source (custom format, no owners/privileges/comments so it
#      restores into any role, e.g. a scratch Postgres or a Neon branch);
#   2. restore it into an EMPTY scratch database and check it is complete:
#      same number of public tables and SequelizeMeta rows as the source,
#      every TABLE DATA entry of the dump loaded (--exit-on-error);
#   3. encrypt the dump (AES-256, PBKDF2) and delete the plaintext;
#   4. write a manifest + a markdown summary (GitHub job summary when set).
#
# Required env:
#   SOURCE_DATABASE_URL   database to back up (read-only use)
#   RESTORE_DATABASE_URL  empty scratch database; it is filled by the check
#   BACKUP_PASSPHRASE     encryption passphrase (>= 24 chars)
#   OUT_DIR               where the encrypted dump and manifest are written
# Optional env:
#   PG_BIN                directory holding pg_dump/pg_restore/psql (>= server major)
#   BACKUP_LABEL          label in the file name (default: db)
#
# Decrypt later with:
#   openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE \
#     -in <file>.dump.enc -out <file>.dump
set -euo pipefail

: "${SOURCE_DATABASE_URL:?SOURCE_DATABASE_URL is required}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is required}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
: "${OUT_DIR:?OUT_DIR is required}"
if [ "${#BACKUP_PASSPHRASE}" -lt 24 ]; then
  echo "BACKUP_PASSPHRASE must be at least 24 characters" >&2
  exit 1
fi

bin() { if [ -n "${PG_BIN:-}" ]; then echo "$PG_BIN/$1"; else echo "$1"; fi; }
PG_DUMP=$(bin pg_dump)
PG_RESTORE=$(bin pg_restore)
PSQL=$(bin psql)

LABEL=${BACKUP_LABEL:-db}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$OUT_DIR"
DUMP="$OUT_DIR/$LABEL-$STAMP.dump"
ENC="$DUMP.enc"
MANIFEST="$OUT_DIR/$LABEL-$STAMP.manifest.json"
trap 'rm -f "$DUMP"' EXIT

q() { "$PSQL" "$1" -X -q -v ON_ERROR_STOP=1 -tAc "$2"; }
TABLES_SQL="SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
META_SQL='SELECT count(*) FROM "SequelizeMeta"'

echo "pg_dump: $("$PG_DUMP" --version)"
STARTED=$(date -u +%s)
"$PG_DUMP" --format=custom --no-owner --no-privileges --no-comments \
  --file "$DUMP" --dbname "$SOURCE_DATABASE_URL"
DUMP_SECONDS=$(( $(date -u +%s) - STARTED ))
DUMP_BYTES=$(wc -c < "$DUMP" | tr -d ' ')
DATA_ENTRIES=$("$PG_RESTORE" --list "$DUMP" | grep -c ' TABLE DATA ' || true)

if [ "$(q "$RESTORE_DATABASE_URL" "$TABLES_SQL")" != "0" ]; then
  echo "RESTORE_DATABASE_URL must point at an empty database" >&2
  exit 1
fi
STARTED=$(date -u +%s)
"$PG_RESTORE" --exit-on-error --no-owner --no-privileges \
  --dbname "$RESTORE_DATABASE_URL" "$DUMP"
RESTORE_SECONDS=$(( $(date -u +%s) - STARTED ))

SRC_TABLES=$(q "$SOURCE_DATABASE_URL" "$TABLES_SQL")
RES_TABLES=$(q "$RESTORE_DATABASE_URL" "$TABLES_SQL")
SRC_META=$(q "$SOURCE_DATABASE_URL" "$META_SQL")
RES_META=$(q "$RESTORE_DATABASE_URL" "$META_SQL")

KEY_COUNTS=""
for t in location user product order transaction; do
  if [ "$(q "$RESTORE_DATABASE_URL" "SELECT to_regclass('public.\"$t\"') IS NOT NULL")" = "t" ]; then
    KEY_COUNTS="$KEY_COUNTS\"$t\": $(q "$RESTORE_DATABASE_URL" "SELECT count(*) FROM \"$t\""), "
  fi
done
KEY_COUNTS="{${KEY_COUNTS%, }}"

STATUS=ok
REASON=""
if [ "$SRC_TABLES" != "$RES_TABLES" ]; then STATUS=failed; REASON="tables $RES_TABLES restored vs $SRC_TABLES in source"; fi
if [ "$SRC_META" != "$RES_META" ]; then STATUS=failed; REASON="$REASON SequelizeMeta $RES_META restored vs $SRC_META in source"; fi
if [ "$RES_META" = "0" ]; then STATUS=failed; REASON="$REASON SequelizeMeta empty"; fi

openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE \
  -in "$DUMP" -out "$ENC"
rm -f "$DUMP"
ENC_SHA=$( (sha256sum "$ENC" 2>/dev/null || shasum -a 256 "$ENC") | cut -d' ' -f1)
ENC_BYTES=$(wc -c < "$ENC" | tr -d ' ')

cat > "$MANIFEST" <<JSON
{
  "createdAt": "$STAMP",
  "status": "$STATUS",
  "reason": "${REASON# }",
  "file": "$(basename "$ENC")",
  "sha256": "$ENC_SHA",
  "dumpBytes": $DUMP_BYTES,
  "encryptedBytes": $ENC_BYTES,
  "dumpSeconds": $DUMP_SECONDS,
  "restoreSeconds": $RESTORE_SECONDS,
  "tableDataEntries": $DATA_ENTRIES,
  "tables": { "source": $SRC_TABLES, "restored": $RES_TABLES },
  "sequelizeMeta": { "source": $SRC_META, "restored": $RES_META },
  "restoredRows": $KEY_COUNTS
}
JSON

{
  echo "### Database backup $STAMP: $STATUS"
  echo
  echo "| Check | Source | Restored |"
  echo "|---|---|---|"
  echo "| Public tables | $SRC_TABLES | $RES_TABLES |"
  echo "| SequelizeMeta rows | $SRC_META | $RES_META |"
  echo
  echo "Dump $DUMP_BYTES bytes in ${DUMP_SECONDS}s; restore check ${RESTORE_SECONDS}s; $DATA_ENTRIES TABLE DATA entries loaded."
  echo "Encrypted file \`$(basename "$ENC")\` sha256 \`$ENC_SHA\`."
  echo "Restored rows: \`$KEY_COUNTS\`"
  if [ -n "$REASON" ]; then
    echo
    echo "**Failed:** ${REASON# }"
  fi
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"

[ "$STATUS" = "ok" ]
