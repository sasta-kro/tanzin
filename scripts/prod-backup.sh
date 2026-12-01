#!/usr/bin/env bash
# Backup for the Tanzin production stack: PostgreSQL logical dump, hot
# Navidrome SQLite backup, a counts-and-digests manifest for restore
# verification, and the protected recovery material (secret files plus the
# environment file).
#
#   scripts/prod-backup.sh --env-file FILE [--keep N]
#
# Backups land under TANZIN_DATA_ROOT/backups as timestamped directories.
# The backup is assembled in a private staging directory and renamed into
# place only once complete, so a published backup directory is never
# partial. Counts and digests are read FROM THE ARTIFACTS (the dump is
# restored into a throwaway in-container PostgreSQL, the engine counts come
# from the copied database file), never from the live databases, so routine
# writes between snapshot and verification cannot produce a manifest the
# restore would falsely fail against. Caches, metrics and media are never
# copied. A backup stored only on the same disk as the database protects
# nothing: copy at least the newest directory off the guest after every run
# (see the operator notes). Every backup carries the recovery material; a
# secrets-free backup cannot start a restored stack and is not produced.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/scripts/prod-backup-integrity.sh"
ENV_FILE=""
KEEP=14

while [ $# -gt 0 ]; do
    case "$1" in
        --env-file) ENV_FILE="${2:?}"; shift 2 ;;
        --keep) KEEP="${2:?}"; shift 2 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
if [ -z "$ENV_FILE" ]; then
    echo "usage: $0 --env-file FILE [--keep N]" >&2
    exit 2
fi
if [ ! -f "$ENV_FILE" ]; then
    echo "env file not found: $ENV_FILE" >&2
    exit 2
fi
if ! [[ "$KEEP" =~ ^[1-9][0-9]*$ ]]; then
    echo "FAIL: --keep must be a positive decimal integer, got '$KEEP'" >&2
    exit 2
fi

# shellcheck disable=SC1090
set -a; source "$ENV_FILE"; set +a
: "${TANZIN_DATA_ROOT:?TANZIN_DATA_ROOT missing in env file}"
: "${TANZIN_SECRETS_DIR:?TANZIN_SECRETS_DIR missing in env file}"

compose() { docker compose -f "$ROOT/compose.prod.yml" --env-file "$ENV_FILE" "$@"; }
BACKUPS_DIR="$TANZIN_DATA_ROOT/backups"
install -d -m 700 "$BACKUPS_DIR"

# One backup at a time: concurrent runs would collide on the timestamped
# directory and on the engine container's temporary backup file. A crashed
# run leaves this behind; remove it manually after confirming no backup is
# running.
LOCK_DIR="$BACKUPS_DIR/.backup-lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    echo "FAIL: another backup appears to be running ($LOCK_DIR exists)." >&2
    echo "      If no backup is running, remove it with: rmdir $LOCK_DIR" >&2
    exit 1
fi
# Defined before the trap installs so an early exit (for example a missing
# service) cannot make the cleanup handler itself fail on an unset
# variable and mask the real exit status.
STAGE_DIR=""
ENGINE_TMP=""
PUBLISHED=0
cleanup() {
    if [ -n "$ENGINE_TMP" ]; then
        compose exec -T navidrome rm -f "$ENGINE_TMP" >/dev/null 2>&1 || true
    fi
    rmdir "$LOCK_DIR" 2>/dev/null || true
    if [ "$PUBLISHED" -eq 0 ] && [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
        rm -rf "$STAGE_DIR"
        echo "    (incomplete staging removed; nothing was published)"
    fi
}
trap cleanup EXIT

STACK_RUNNING=$(compose ps --status running --format '{{.Service}}')
if ! grep -qx postgres <<< "$STACK_RUNNING"; then
    echo "FAIL: the production postgres service is not running; a backup needs it." >&2
    exit 1
fi
if ! grep -qx navidrome <<< "$STACK_RUNNING"; then
    echo "FAIL: the production navidrome service is not running; a backup needs it." >&2
    exit 1
fi

STAMP=$(date -u +%Y%m%d-%H%M%S)
OUT_DIR="$BACKUPS_DIR/tanzin-backup-$STAMP"
if [ -e "$OUT_DIR" ]; then
    echo "FAIL: $OUT_DIR already exists; refusing to overwrite." >&2
    exit 1
fi
STAGE_DIR=$(mktemp -d "$BACKUPS_DIR/.staging-tanzin-backup.XXXXXX")
echo "==> backup target: $OUT_DIR (staging in $STAGE_DIR)"

echo "==> PostgreSQL logical dump"
compose exec -T postgres pg_dump -U tanzin -d tanzin --format=custom --no-owner > "$STAGE_DIR/postgres.dump"
pg_dump_size=$(wc -c < "$STAGE_DIR/postgres.dump" | tr -d ' ')
echo "    postgres.dump: ${pg_dump_size} bytes"
if [ "$pg_dump_size" -lt 1024 ]; then
    echo "FAIL: pg_dump output suspiciously small; aborting without publishing or pruning." >&2
    exit 1
fi

echo "==> Navidrome hot SQLite backup"
# The engine image ships sqlite3; .backup uses the SQLite online-backup API
# and is safe while Navidrome is serving. The temporary file name is unique
# to this run so a concurrent engine-side operation cannot collide.
ENGINE_TMP=/tmp/backup-$$-$(date +%s).db
compose exec -T navidrome sh -c "sqlite3 /data/navidrome.db '.backup $ENGINE_TMP' && chmod 644 '$ENGINE_TMP'"
compose cp navidrome:"$ENGINE_TMP" "$STAGE_DIR/navidrome.db" >/dev/null
compose exec -T navidrome rm -f "$ENGINE_TMP"
ENGINE_TMP=""
echo "    navidrome.db: $(wc -c < "$STAGE_DIR/navidrome.db" | tr -d ' ') bytes"

echo "==> counts and digests from the artifacts"
# PostgreSQL figures come from a throwaway in-container instance that
# restores the just-written dump: the manifest therefore describes exactly
# the snapshot the restore will replay, and every backup proves its own
# dump restorable.
PG_COUNTS_SCRIPT=$(cat <<'PGEOF'
set -e
# The image keeps uid 0 when its entrypoint is overridden, so the caller
# runs this as --user postgres. The throwaway instance listens on a unix
# socket only: no network, no port, and local trust authentication.
initdb -U postgres -D /tmp/pgcheck >/dev/null 2>&1
pg_ctl -D /tmp/pgcheck -o "-c listen_addresses= -c unix_socket_directories=/tmp -p 55432" -w -t 30 start >/dev/null 2>&1
psql -h /tmp -p 55432 -U postgres -d postgres -v ON_ERROR_STOP=1 -q -c "create database tanzincheck" >/dev/null
# The dump carries no roles, so everything is restored and queried as the
# throwaway superuser; --no-owner leaves no ownership references behind.
pg_restore -h /tmp -p 55432 -U postgres -d tanzincheck --no-owner "$DUMP" >/dev/null 2>&1
psql -h /tmp -p 55432 -U postgres -d tanzincheck -At -F' ' -c \
  "select count(*), md5(coalesce(string_agg(id::text, ',' order by id), '')) from users" \
  -c "select count(*), md5(coalesce(string_agg(id::text, ',' order by id), '')) from sessions" \
  -c "select count(*), md5(coalesce(string_agg(id::text, ',' order by id), '')) from play_events"
pg_ctl -D /tmp/pgcheck stop >/dev/null 2>&1
PGEOF
)
PG_COUNTS=$(docker run --rm --network none --user postgres \
    -v "$STAGE_DIR:/backup:ro" -e DUMP=/backup/postgres.dump -e PGDATA=/tmp/pgcheck \
    -e COUNTS="$PG_COUNTS_SCRIPT" \
    --entrypoint sh postgres:17.12-alpine -c 'cd /tmp && eval "$COUNTS"')
USERS=$(echo "$PG_COUNTS" | sed -n '1p' | cut -d' ' -f1)
USERS_DIGEST=$(echo "$PG_COUNTS" | sed -n '1p' | cut -d' ' -f2)
SESSIONS=$(echo "$PG_COUNTS" | sed -n '2p' | cut -d' ' -f1)
SESSIONS_DIGEST=$(echo "$PG_COUNTS" | sed -n '2p' | cut -d' ' -f2)
PLAY_EVENTS=$(echo "$PG_COUNTS" | sed -n '3p' | cut -d' ' -f1)
PLAY_EVENTS_DIGEST=$(echo "$PG_COUNTS" | sed -n '3p' | cut -d' ' -f2)
for pair in "users $USERS $USERS_DIGEST" "sessions $SESSIONS $SESSIONS_DIGEST" "play_events $PLAY_EVENTS $PLAY_EVENTS_DIGEST"; do
    set -- $pair
    if [ -z "$2" ] || [ -z "$3" ]; then
        echo "FAIL: could not derive $1 figures from the dump; aborting without publishing." >&2
        exit 1
    fi
    echo "    $1: $2 (digest ${3:0:12}...)"
done

# Engine figures come from the copied database file, not the live engine.
# Navidrome 0.65 stores likes in annotation.starred and playlist entries in
# playlist_tracks; an unreadable figure records null and the restore skips
# it rather than comparing garbage. Digests hash the ordered concatenation
# HOST-side: the sqlite3 build inside the engine image ships no md5 SQL
# function.
host_md5() {
    if command -v md5 >/dev/null 2>&1; then
        printf '%s' "$1" | md5 -q
    else
        printf '%s' "$1" | md5sum | cut -d' ' -f1
    fi
}
engine_count() {
    local query="$1"
    local value
    value=$(docker run --rm --network none --entrypoint sh \
        -v "$STAGE_DIR:/backup:ro" deluan/navidrome:0.65.0 \
        -c "cp /backup/navidrome.db /tmp/check.db && sqlite3 /tmp/check.db \"$query\"" 2>/dev/null || true)
    if [[ "$value" =~ ^[0-9]+$ ]]; then echo "$value"; else echo null; fi
}
engine_concat() {
    local query="$1"
    docker run --rm --network none --entrypoint sh \
        -v "$STAGE_DIR:/backup:ro" deluan/navidrome:0.65.0 \
        -c "cp /backup/navidrome.db /tmp/check.db && sqlite3 /tmp/check.db \"$query\"" 2>/dev/null || true
}
engine_digest() {
    local digest
    digest=$(host_md5 "$(engine_concat "$1")")
    if [[ "$digest" =~ ^[0-9a-f]{32}$ ]]; then echo "\"$digest\""; else echo null; fi
}
PLAYLISTS=$(engine_count "select count(*) from playlist")
PLAYLISTS_DIGEST=$(engine_digest "select coalesce(group_concat(id, ','), '') from (select id from playlist order by id)")
ENTRIES=$(engine_count "select count(*) from playlist_tracks")
STARRED=$(engine_count "select count(*) from annotation where starred = 1")
STARRED_DIGEST=$(engine_digest "select coalesce(group_concat(user_id || ':' || item_id, ','), '') from (select user_id, item_id from annotation where starred = 1 order by user_id, item_id)")

cat > "$STAGE_DIR/counts.json" <<EOF
{
  "created_at_utc": "$STAMP",
  "postgres": {"users": $USERS, "sessions": $SESSIONS, "play_events": $PLAY_EVENTS},
  "postgres_digests": {"users": "$USERS_DIGEST", "sessions": "$SESSIONS_DIGEST", "play_events": "$PLAY_EVENTS_DIGEST"},
  "navidrome": {"playlists": $PLAYLISTS, "playlist_entries": $ENTRIES, "starred": $STARRED},
  "navidrome_digests": {"playlists": $PLAYLISTS_DIGEST, "starred": $STARRED_DIGEST}
}
EOF
python3 - "$STAGE_DIR/counts.json" <<'PYEOF'
import json, sys
with open(sys.argv[1]) as f:
    json.load(f)
PYEOF
cat "$STAGE_DIR/counts.json"

echo "==> protected recovery material (secrets and env)"
# COPYFILE_DISABLE keeps macOS tar from storing AppleDouble ._* metadata
# sidecars (the --exclude flag does not catch them: they are emitted as
# archive metadata, not walked as files), and the restore validates that
# the archive contains exactly the expected secret files.
SECRET_DIRECTORY=$(basename "$TANZIN_SECRETS_DIR")
SECRET_PATHS=()
for name in "${BACKUP_SECRET_FILES[@]}"; do
    if [ ! -f "$TANZIN_SECRETS_DIR/$name" ] || [ -L "$TANZIN_SECRETS_DIR/$name" ]; then
        echo "FAIL: expected a regular secret file named $name" >&2
        exit 1
    fi
    SECRET_PATHS+=("$SECRET_DIRECTORY/$name")
done
COPYFILE_DISABLE=1 tar --no-recursion -C "$TANZIN_SECRETS_DIR/.." \
    -czf "$STAGE_DIR/secrets.tar.gz" -- "$SECRET_DIRECTORY" "${SECRET_PATHS[@]}"
cp "$ENV_FILE" "$STAGE_DIR/environment.env"
chmod 600 "$STAGE_DIR/secrets.tar.gz" "$STAGE_DIR/environment.env"
echo "    secrets.tar.gz and environment.env written (mode 600)"

echo "==> integrity manifest"
# Hash an explicit file list into a temporary name, then rename. A plain
# `sha256sum *` cannot be used: when shasum is unavailable (typical Linux
# guest) its failed redirect has already created an empty SHA256SUMS, the
# fallback glob then includes the manifest itself, and the recorded
# self-hash can never verify.
MANIFEST_FILES=(postgres.dump navidrome.db counts.json secrets.tar.gz environment.env)
if command -v shasum >/dev/null 2>&1; then
    ( cd "$STAGE_DIR" && shasum -a 256 "${MANIFEST_FILES[@]}" > SHA256SUMS.tmp )
else
    ( cd "$STAGE_DIR" && sha256sum "${MANIFEST_FILES[@]}" > SHA256SUMS.tmp )
fi
mv -f "$STAGE_DIR/SHA256SUMS.tmp" "$STAGE_DIR/SHA256SUMS"
chmod 600 "$STAGE_DIR"/*

echo "==> publishing"
mv "$STAGE_DIR" "$OUT_DIR"
PUBLISHED=1
echo "    published $OUT_DIR"

echo "==> pruning (keeping newest $KEEP)"
ls -1dt "$BACKUPS_DIR"/tanzin-backup-* 2>/dev/null | awk -v keep="$KEEP" 'NR > keep' | while IFS= read -r old; do
    [ -d "$old" ] && [ ! -L "$old" ] || continue
    echo "    removing $(basename "$old")"
    rm -rf "$old"
done

echo "backup complete."
echo "REMEMBER: copy $OUT_DIR off this guest; an on-disk-only backup does not survive disk failure."
