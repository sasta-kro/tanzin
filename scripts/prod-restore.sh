#!/usr/bin/env bash
# Restore rehearsal and recovery for the Tanzin production stack.
#
#   scripts/prod-restore.sh --backup-dir DIR --data-root DIR --secrets-dir DIR
#                           [--project-name NAME] [--keep-on-failure]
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
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR=""
DATA_ROOT=""
SECRETS_DIR=""
PROJECT_NAME="tanzin-restore-$$"
KEEP_ON_FAILURE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --backup-dir) BACKUP_DIR="${2:?}"; shift 2 ;;
        --data-root) DATA_ROOT="${2:?}"; shift 2 ;;
        --secrets-dir) SECRETS_DIR="${2:?}"; shift 2 ;;
        --project-name) PROJECT_NAME="${2:?}"; shift 2 ;;
        --keep-on-failure) KEEP_ON_FAILURE=1; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "$BACKUP_DIR" ] || [ -z "$DATA_ROOT" ] || [ -z "$SECRETS_DIR" ]; then
    echo "usage: $0 --backup-dir DIR --data-root DIR --secrets-dir DIR [--project-name NAME] [--keep-on-failure]" >&2
    exit 2
fi

for required in postgres.dump navidrome.db counts.json; do
    if [ ! -f "$BACKUP_DIR/$required" ]; then
        echo "FAIL: $BACKUP_DIR is missing $required" >&2
        exit 2
    fi
done

cleanup() {
    if [ "${RESTORE_FAILED:-0}" -eq 1 ] && [ "$KEEP_ON_FAILURE" -eq 0 ]; then
        echo "==> restore failed: removing the disposable target and stack"
        docker compose -p "$PROJECT_NAME" -f "$ROOT/compose.prod.yml" down -v --remove-orphans >/dev/null 2>&1 || true
        rm -rf "$DATA_ROOT" "$SECRETS_DIR"
    else
        echo "==> leaving the disposable stack and target for inspection (project: $PROJECT_NAME)"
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
chown -R 65534:65534 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability"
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
chown 65534:65534 "$DATA_ROOT/navidrome-data/navidrome.db"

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

EXPECTED_PLAYLISTS=$(count_field navidrome playlists)
GOT_PLAYLISTS=$(docker run --rm -v "$DATA_ROOT/navidrome-data:/data:ro" deluan/navidrome:0.65.0 \
    sh -c "sqlite3 /data/navidrome.db 'select count(*) from playlist'" 2>/dev/null || echo "?")
check_count playlists "$GOT_PLAYLISTS" "$EXPECTED_PLAYLISTS"

if [ "$DRIFT" -eq 1 ]; then
    echo "restore verification FAILED" >&2
    RESTORE_FAILED=1
    exit 1
fi

echo "restore complete and verified."
echo "disposable project: $PROJECT_NAME (tear down with: docker compose -p $PROJECT_NAME -f $ROOT/compose.prod.yml down -v --remove-orphans)"
