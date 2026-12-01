#!/usr/bin/env bash
# Backup for the Tanzin production stack: PostgreSQL logical dump, hot
# Navidrome SQLite backup, a counts manifest for restore verification, and
# the protected recovery material (secret files plus the environment file).
#
#   scripts/prod-backup.sh --env-file FILE [--keep N] [--no-secrets]
#
# Backups land under TANZIN_DATA_ROOT/backups as timestamped directories.
# Caches, metrics and media are never copied. A backup stored only on the
# same disk as the database protects nothing: copy at least the newest
# directory off the guest after every run (see the operator notes).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE=""
KEEP=14
INCLUDE_SECRETS=1

while [ $# -gt 0 ]; do
    case "$1" in
        --env-file) ENV_FILE="${2:?}"; shift 2 ;;
        --keep) KEEP="${2:?}"; shift 2 ;;
        --no-secrets) INCLUDE_SECRETS=0; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
if [ -z "$ENV_FILE" ]; then
    echo "usage: $0 --env-file FILE [--keep N] [--no-secrets]" >&2
    exit 2
fi
if [ ! -f "$ENV_FILE" ]; then
    echo "env file not found: $ENV_FILE" >&2
    exit 2
fi

# shellcheck disable=SC1090
set -a; source "$ENV_FILE"; set +a
: "${TANZIN_DATA_ROOT:?TANZIN_DATA_ROOT missing in env file}"
: "${TANZIN_SECRETS_DIR:?TANZIN_SECRETS_DIR missing in env file}"

COMPOSE="docker compose -f $ROOT/compose.prod.yml --env-file $ENV_FILE"

STACK_RUNNING=$($COMPOSE ps --status running --format '{{.Service}}' 2>/dev/null | sort | tr '\n' ' ')
if ! echo "$STACK_RUNNING" | grep -q postgres; then
    echo "FAIL: the production postgres service is not running; a backup needs it." >&2
    exit 1
fi

STAMP=$(date -u +%Y%m%d-%H%M%S)
OUT_DIR="$TANZIN_DATA_ROOT/backups/tanzin-backup-$STAMP"
install -d -m 700 "$OUT_DIR"
echo "==> backup target: $OUT_DIR"

echo "==> PostgreSQL logical dump"
$COMPOSE exec -T postgres pg_dump -U tanzin -d tanzin --format=custom --no-owner > "$OUT_DIR/postgres.dump"
pg_dump_size=$(wc -c < "$OUT_DIR/postgres.dump" | tr -d ' ')
echo "    postgres.dump: ${pg_dump_size} bytes"
if [ "$pg_dump_size" -lt 1024 ]; then
    echo "FAIL: pg_dump output suspiciously small; aborting without pruning." >&2
    exit 1
fi

echo "==> Navidrome hot SQLite backup"
# The engine image ships sqlite3; .backup uses the SQLite online-backup API
# and is safe while Navidrome is serving.
$COMPOSE exec -T navidrome sh -c "rm -f /tmp/backup.db && sqlite3 /data/navidrome.db '.backup /tmp/backup.db' && chmod 644 /tmp/backup.db"
$COMPOSE cp navidrome:/tmp/backup.db "$OUT_DIR/navidrome.db" >/dev/null
$COMPOSE exec -T navidrome rm -f /tmp/backup.db
echo "    navidrome.db: $(wc -c < "$OUT_DIR/navidrome.db" | tr -d ' ') bytes"

echo "==> counts manifest"
USERS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from users')
SESSIONS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from sessions')
PLAY_EVENTS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from play_events')
PLAYLISTS=$($COMPOSE exec -T navidrome sh -c "sqlite3 /data/navidrome.db 'select count(*) from playlist'" 2>/dev/null || echo "?")
STARRED=$($COMPOSE exec -T navidrome sh -c "sqlite3 /data/navidrome.db 'select count(*) from starred'" 2>/dev/null || echo "?")
cat > "$OUT_DIR/counts.json" <<EOF
{
  "created_at_utc": "$STAMP",
  "postgres": {"users": $USERS, "sessions": $SESSIONS, "play_events": $PLAY_EVENTS},
  "navidrome": {"playlists": ${PLAYLISTS:-0}, "starred": ${STARRED:-0}}
}
EOF
cat "$OUT_DIR/counts.json"

if [ "$INCLUDE_SECRETS" -eq 1 ]; then
    echo "==> protected recovery material (secrets and env)"
    tar -C "$TANZIN_SECRETS_DIR/.." -czf "$OUT_DIR/secrets.tar.gz" "$(basename "$TANZIN_SECRETS_DIR")"
    cp "$ENV_FILE" "$OUT_DIR/environment.env"
    chmod 600 "$OUT_DIR/secrets.tar.gz" "$OUT_DIR/environment.env"
    echo "    secrets.tar.gz and environment.env written (mode 600)"
fi

echo "==> integrity manifest"
( cd "$OUT_DIR" && shasum -a 256 * > SHA256SUMS 2>/dev/null || (cd "$OUT_DIR" && sha256sum * > SHA256SUMS) )
chmod 600 "$OUT_DIR"/*

echo "==> pruning (keeping newest $KEEP)"
ls -1dt "$TANZIN_DATA_ROOT/backups"/tanzin-backup-* 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
    echo "    removing $(basename "$old")"
    rm -rf "$old"
done

echo "backup complete."
echo "REMEMBER: copy $OUT_DIR off this guest; an on-disk-only backup does not survive disk failure."
