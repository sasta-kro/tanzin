#!/usr/bin/env bash
# Restore rehearsal and recovery for the Tanzin production stack.
#
#   scripts/prod-restore.sh --backup-dir DIR --data-root DIR --secrets-dir DIR
#                           [--project-name NAME] [--rehearsal] [--keep-on-failure]
#
# Safety properties, verified by the rehearsal:
#   - the target data root must not back any running container (docker
#     inspect of every running container's mounts is compared against it)
#   - the target must be empty or nonexistent, so a restore never merges
#     into live state
#   - archive integrity (SHA256SUMS) and dump readability (pg_restore --list)
#     are verified BEFORE anything is written
#   - restore runs in its own disposable compose project; the production or
#     development stacks are untouched
#   - the restored databases are compared against the backup's counts
#     manifest and a nonzero exit reports any drift
#   - on failure NOTHING is deleted by default, so a real recovery keeps
#     its evidence and restored secret material; automatic teardown of the
#     disposable target requires the explicit --rehearsal flag
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR=""
DATA_ROOT=""
SECRETS_DIR=""
PROJECT_NAME="tanzin-restore-$$"
KEEP_ON_FAILURE=0
REHEARSAL=0

while [ $# -gt 0 ]; do
    case "$1" in
        --backup-dir) BACKUP_DIR="${2:?}"; shift 2 ;;
        --data-root) DATA_ROOT="${2:?}"; shift 2 ;;
        --secrets-dir) SECRETS_DIR="${2:?}"; shift 2 ;;
        --project-name) PROJECT_NAME="${2:?}"; shift 2 ;;
        --keep-on-failure) KEEP_ON_FAILURE=1; shift ;;
        --rehearsal) REHEARSAL=1; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "$BACKUP_DIR" ] || [ -z "$DATA_ROOT" ] || [ -z "$SECRETS_DIR" ]; then
    echo "usage: $0 --backup-dir DIR --data-root DIR --secrets-dir DIR [--project-name NAME] [--rehearsal] [--keep-on-failure]" >&2
    exit 2
fi

for required in postgres.dump navidrome.db counts.json; do
    if [ ! -f "$BACKUP_DIR/$required" ]; then
        echo "FAIL: $BACKUP_DIR is missing $required" >&2
        exit 2
    fi
done

cleanup() {
    if [ "${RESTORE_FAILED:-0}" -eq 1 ] && [ "$REHEARSAL" -eq 1 ] && [ "$KEEP_ON_FAILURE" -eq 0 ]; then
        echo "==> restore failed: removing the disposable rehearsal target and stack (--rehearsal)"
        # The production compose file carries required variables, so `down`
        # must resolve it with the same env file the stack was started
        # with, or it fails before touching anything.
        if [ -n "${ENV_FILE:-}" ] && [ -f "$ENV_FILE" ]; then
            docker compose -p "$PROJECT_NAME" -f "$ROOT/compose.prod.yml" --env-file "$ENV_FILE" \
                down -v --remove-orphans >/dev/null 2>&1 || true
        fi
        # Belt and braces: force-remove anything the project left behind
        # BEFORE deleting the target its postgres might still be writing.
        docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" | while read -r cid; do
            [ -n "$cid" ] && docker rm -f "$cid" >/dev/null 2>&1 || true
        done
        rm -rf "$DATA_ROOT" "$SECRETS_DIR"
    else
        echo "==> leaving the stack and target in place for inspection (project: $PROJECT_NAME)"
        if [ "${RESTORE_FAILED:-0}" -eq 1 ]; then
            echo "    nothing was auto-removed: teardown is opt-in via --rehearsal"
            echo "    remove manually: docker compose -p $PROJECT_NAME -f $ROOT/compose.prod.yml --env-file <env file> down -v --remove-orphans"
        fi
    fi
}
trap cleanup EXIT

echo "==> verifying the target is not in use by any running container"
case "$DATA_ROOT" in
    /*) ;;
    *) echo "FAIL: --data-root must be absolute" >&2; exit 2 ;;
esac
RESOLVED_TARGET="$(cd "$(dirname "$DATA_ROOT")" && pwd)/$(basename "$DATA_ROOT")"
for container in $(docker ps -q); do
    while read -r mount; do
        if [ -n "$mount" ] && [[ "$mount" == "$RESOLVED_TARGET"* ]]; then
            echo "FAIL: $RESOLVED_TARGET backs the running container $(docker inspect -f '{{.Name}}' "$container") ($mount)" >&2
            echo "      restore into a disposable directory instead" >&2
            exit 2
        fi
    done < <(docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "$container")
done

if [ -e "$DATA_ROOT" ] && [ -n "$(ls -A "$DATA_ROOT" 2>/dev/null)" ]; then
    echo "FAIL: target $DATA_ROOT exists and is not empty; a restore never merges into existing state" >&2
    exit 2
fi
if [ -e "$SECRETS_DIR" ]; then
    echo "FAIL: target secrets dir $SECRETS_DIR exists; pass a fresh path" >&2
    exit 2
fi

echo "==> verifying archive integrity"
if [ -f "$BACKUP_DIR/SHA256SUMS" ]; then
    ( cd "$BACKUP_DIR" && shasum -a 256 -c SHA256SUMS --quiet 2>/dev/null ) \
        || ( cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS --quiet )
    echo "    checksums verified"
else
    echo "    no SHA256SUMS present (older backup); continuing with structural checks"
fi

echo "==> verifying the dump is readable before writing anything"
if ! docker run --rm -v "$BACKUP_DIR/postgres.dump:/dump:ro" postgres:17.12-alpine \
        pg_restore --list /dump >/dev/null 2>&1; then
    echo "FAIL: pg_restore cannot read $BACKUP_DIR/postgres.dump; refusing to touch the target" >&2
    exit 2
fi
echo "    dump structure verified"

echo "==> preparing the disposable target"
install -d -m 700 "$DATA_ROOT/postgres"
install -d -m 750 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability" "$DATA_ROOT/backups"
# Ownership by explicit uid needs root. On other hosts (Docker Desktop
# rehearsals, non-root operators) the chown is skipped with a note, matching
# prod-bootstrap.sh: container startup maps ownership there.
if [ "$(id -u)" -eq 0 ]; then
    chown -R 65534:65534 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability"
else
    echo "    chown to 65534 skipped (not root; container startup handles ownership)"
fi
install -d -m 700 "$SECRETS_DIR"

if [ -f "$BACKUP_DIR/secrets.tar.gz" ]; then
    tar -xzf "$BACKUP_DIR/secrets.tar.gz" --strip-components 1 -C "$SECRETS_DIR"
    chmod -R go-rwx "$SECRETS_DIR"
    echo "    recovery material restored into $SECRETS_DIR"
else
    echo "FAIL: backup carries no secrets.tar.gz; the restored stack cannot be brought up" >&2
    exit 2
fi

# A disposable environment for the target stack: same shape as production,
# unique project name, no published ports, placeholder public origin.
MUSIC_DIR="$DATA_ROOT/music-empty"
install -d -m 755 "$MUSIC_DIR"
ENV_FILE="$DATA_ROOT/restore.env"
cat > "$ENV_FILE" <<EOF
TANZIN_DATA_ROOT=$DATA_ROOT
TANZIN_SECRETS_DIR=$SECRETS_DIR
TANZIN_MUSIC_DIR=$MUSIC_DIR
TANZIN_PUBLIC_ORIGIN=http://localhost:0
TANZIN_RELEASE_VERSION=restore
TANZIN_OTEL_EXPORTER_OTLP_ENDPOINT=
EOF

COMPOSE="docker compose -p $PROJECT_NAME -f $ROOT/compose.prod.yml --env-file $ENV_FILE"

echo "==> starting the disposable postgres"
$COMPOSE up -d --build postgres >/dev/null
for _ in $(seq 1 60); do
    if $COMPOSE exec -T postgres pg_isready -U tanzin -d tanzin >/dev/null 2>&1; then break; fi
    sleep 2
done
$COMPOSE exec -T postgres pg_isready -U tanzin -d tanzin >/dev/null

echo "==> restoring PostgreSQL"
docker compose -p "$PROJECT_NAME" -f "$ROOT/compose.prod.yml" --env-file "$ENV_FILE" \
    exec -T postgres pg_restore -U tanzin -d tanzin --no-owner --role=tanzin \
    < "$BACKUP_DIR/postgres.dump"

echo "==> restoring Navidrome state"
install -m 644 "$BACKUP_DIR/navidrome.db" "$DATA_ROOT/navidrome-data/navidrome.db"
if [ "$(id -u)" -eq 0 ]; then
    chown 65534:65534 "$DATA_ROOT/navidrome-data/navidrome.db"
else
    echo "    chown of navidrome.db skipped (not root)"
fi

echo "==> verifying restored counts against the manifest"
count_field() {
    python3 -c "import json;print(json.load(open('$BACKUP_DIR/counts.json'))['$1']['$2'])"
}
GOT_USERS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from users')
GOT_SESSIONS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from sessions')
GOT_EVENTS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from play_events')
EXPECTED_USERS=$(count_field postgres users)
EXPECTED_SESSIONS=$(count_field postgres sessions)
EXPECTED_EVENTS=$(count_field postgres play_events)

DRIFT=0
check_count() {
    local name="$1" got="$2" want="$3"
    if [ "$got" != "$want" ]; then
        echo "FAIL: restored $name count $got != backup $want" >&2
        DRIFT=1
    else
        echo "    $name: $got == $want"
    fi
}
check_count users "$GOT_USERS" "$EXPECTED_USERS"
check_count sessions "$GOT_SESSIONS" "$EXPECTED_SESSIONS"
check_count play_events "$GOT_EVENTS" "$EXPECTED_EVENTS"

# Engine-side counts: a field recorded as null in the backup (its query
# failed during prod-backup.sh) is skipped rather than compared as garbage.
# The count runs in a fresh navidrome container with the entrypoint
# overridden to sh: the image entrypoint is the navidrome binary itself,
# so a plain `docker run image sh -c ...` is parsed as a navidrome
# subcommand and fails without ever reaching sqlite3. The database is
# copied to the container's writable layer first: it carries the WAL
# journal mode, and SQLite cannot open a WAL database on a read-only
# mount because it must create the -shm/-wal sidecars even to read.
check_engine_count() {
    local name="$1" table="$2" want got
    want=$(count_field navidrome "$name")
    if [ "$want" = "None" ]; then
        echo "    $name: not recorded in the backup manifest, skipping"
        return
    fi
    got=$(docker run --rm --entrypoint sh -v "$DATA_ROOT/navidrome-data:/data:ro" deluan/navidrome:0.65.0 \
        -c "cp /data/navidrome.db /tmp/check.db && sqlite3 /tmp/check.db 'select count(*) from $table'" 2>/dev/null || echo "?")
    check_count "$name" "$got" "$want"
}
check_engine_count playlists playlist
check_engine_count starred starred

if [ "$DRIFT" -eq 1 ]; then
    echo "restore verification FAILED" >&2
    RESTORE_FAILED=1
    exit 1
fi

echo "restore complete and verified."
echo "disposable project: $PROJECT_NAME (tear down with: docker compose -p $PROJECT_NAME -f $ROOT/compose.prod.yml --env-file $ENV_FILE down -v --remove-orphans)"
