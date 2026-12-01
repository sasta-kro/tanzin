#!/usr/bin/env bash
# Restore rehearsal and recovery for the Tanzin production stack.
#
#   scripts/prod-restore.sh --backup-dir DIR --data-root DIR --secrets-dir DIR
#                           [--project-name NAME] [--rehearsal] [--keep-on-failure]
#
# Safety properties, verified by the rehearsal:
#   - every recovery input is validated BEFORE anything is written: the
#     archive checksums, the dump's readability, the manifest's structure
#     and the recovery material archive
#   - the restore never joins an existing Compose project: a caller-supplied
#     project name with any existing container or network is refused, so a
#     mistaken name cannot touch a running stack
#   - the target data root and secrets dir must each be empty or
#     nonexistent, must not overlap each other, and must not overlap the
#     mount of any running container in either direction (ancestor or
#     descendant), compared by path component after physical resolution
#   - restore runs in its own disposable compose project; the production or
#     development stacks are untouched
#   - the restored databases are compared against the backup's counts AND
#     content digests; a nonzero exit reports any drift
#   - on failure NOTHING is deleted by default, so a real recovery keeps
#     its evidence and restored secret material; automatic teardown of the
#     disposable target requires the explicit --rehearsal flag, and even
#     then only the directories this invocation created and the resources
#     carrying this invocation's project label are removed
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

# Directories this invocation created; only these are ever removed.
CREATED_DATA=0
CREATED_SECRETS=0
ENV_FILE=""

cleanup() {
    if [ "${RESTORE_FAILED:-0}" -eq 1 ] && [ "$REHEARSAL" -eq 1 ] && [ "$KEEP_ON_FAILURE" -eq 0 ]; then
        echo "==> restore failed: removing the disposable rehearsal target and stack (--rehearsal)"
        # The production compose file carries required variables, so `down`
        # must resolve it with the same env file the stack was started
        # with, or it fails before touching anything.
        if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then
            docker compose -p "$PROJECT_NAME" -f "$ROOT/compose.prod.yml" --env-file "$ENV_FILE" \
                down -v --remove-orphans >/dev/null 2>&1 || true
        fi
        # Belt and braces: force-remove anything carrying this project's
        # label BEFORE deleting a target its postgres might still write.
        docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" | while read -r cid; do
            [ -n "$cid" ] && docker rm -f "$cid" >/dev/null 2>&1 || true
        done
        [ "$CREATED_DATA" -eq 1 ] && rm -rf "$DATA_ROOT"
        [ "$CREATED_SECRETS" -eq 1 ] && rm -rf "$SECRETS_DIR"
    else
        echo "==> leaving the stack and target in place for inspection (project: $PROJECT_NAME)"
        if [ "${RESTORE_FAILED:-0}" -eq 1 ]; then
            echo "    nothing was auto-removed: teardown is opt-in via --rehearsal"
            echo "    remove manually: docker compose -p $PROJECT_NAME -f $ROOT/compose.prod.yml --env-file <env file> down -v --remove-orphans"
        fi
    fi
}
trap cleanup EXIT

# ---------- validation of the recovery inputs, before any write ----------

echo "==> validating the backup inputs"
for required in postgres.dump navidrome.db counts.json secrets.tar.gz SHA256SUMS; do
    if [ ! -f "$BACKUP_DIR/$required" ]; then
        echo "FAIL: $BACKUP_DIR is missing $required" >&2
        echo "      backups produced by prod-backup.sh always carry it; refuse to restore an incomplete backup" >&2
        exit 2
    fi
done

echo "==> verifying archive integrity"
( cd "$BACKUP_DIR" && shasum -a 256 -c SHA256SUMS --quiet 2>/dev/null ) \
    || ( cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS --quiet )
echo "    checksums verified"

echo "==> verifying the dump is readable before writing anything"
if ! docker run --rm --network none -v "$BACKUP_DIR/postgres.dump:/dump:ro" postgres:17.12-alpine \
        pg_restore --list /dump >/dev/null 2>&1; then
    echo "FAIL: pg_restore cannot read $BACKUP_DIR/postgres.dump; refusing to touch the target" >&2
    exit 2
fi
echo "    dump structure verified"

echo "==> verifying the counts manifest structure"
# The manifest path travels as an argument, never interpolated into the
# Python source. PostgreSQL figures must be present as non-negative
# integers with 32-hex digests; engine figures may be null (their query
# failed during the backup) and are skipped at verification time.
if ! python3 - "$BACKUP_DIR/counts.json" <<'PYEOF'
import json, re, sys
with open(sys.argv[1]) as f:
    d = json.load(f)
pg = d["postgres"]
for key in ("users", "sessions", "play_events"):
    value = pg[key]
    assert isinstance(value, int) and not isinstance(value, bool) and value >= 0, (key, value)
for key in ("users", "sessions", "play_events"):
    value = d["postgres_digests"][key]
    assert re.fullmatch(r"[0-9a-f]{32}", value), ("postgres_digests", key)
engine = d["navidrome"]
for key in ("playlists", "playlist_entries", "starred"):
    value = engine[key]
    assert value is None or (isinstance(value, int) and not isinstance(value, bool) and value >= 0), (key, value)
for key in ("playlists", "starred"):
    value = d["navidrome_digests"][key]
    assert value is None or re.fullmatch(r"[0-9a-f]{32}", value), ("navidrome_digests", key)
PYEOF
then
    echo "FAIL: counts.json is corrupt or has an unsupported structure; refusing to touch the target" >&2
    exit 2
fi
echo "    manifest structure verified"

if ! docker run --rm --network none -v "$BACKUP_DIR/secrets.tar.gz:/arc.tar.gz:ro" postgres:17.12-alpine \
        tar -tzf /arc.tar.gz >/dev/null 2>&1; then
    echo "FAIL: secrets.tar.gz is not a readable archive; refusing to touch the target" >&2
    exit 2
fi
echo "    recovery material archive readable"

# ---------- target and project guards, still before any write ----------

realpath_arg() {
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"
}

# overlaps reports whether two physically resolved paths are equal or one is
# an ancestor of the other, compared by whole path components so siblings
# sharing a string prefix (/a/b vs /a/bx) never match.
overlaps() {
    local a="${1%/}" b="${2%/}"
    [ "$a" = "$b" ] && return 0
    case "$a/" in "$b/"*) return 0 ;; esac
    case "$b/" in "$a/"*) return 0 ;; esac
    return 1
}

echo "==> verifying the target is not in use by any running container"
case "$DATA_ROOT" in
    /*) ;;
    *) echo "FAIL: --data-root must be absolute" >&2; exit 2 ;;
esac
case "$SECRETS_DIR" in
    /*) ;;
    *) echo "FAIL: --secrets-dir must be absolute" >&2; exit 2 ;;
esac
RESOLVED_DATA="$(realpath_arg "$DATA_ROOT")"
RESOLVED_SECRETS="$(realpath_arg "$SECRETS_DIR")"
if overlaps "$RESOLVED_DATA" "$RESOLVED_SECRETS"; then
    echo "FAIL: --data-root and --secrets-dir overlap ($RESOLVED_DATA vs $RESOLVED_SECRETS)" >&2
    exit 2
fi
for container in $(docker ps -q); do
    while read -r mount; do
        [ -z "$mount" ] && continue
        resolved_mount="$mount"
        [ -e "$mount" ] && resolved_mount="$(realpath_arg "$mount")"
        if overlaps "$resolved_mount" "$RESOLVED_DATA"; then
            echo "FAIL: $RESOLVED_DATA overlaps the mount $mount of the running container $(docker inspect -f '{{.Name}}' "$container")" >&2
            echo "      restore into a disposable directory instead" >&2
            exit 2
        fi
        if overlaps "$resolved_mount" "$RESOLVED_SECRETS"; then
            echo "FAIL: $RESOLVED_SECRETS overlaps the mount $mount of the running container $(docker inspect -f '{{.Name}}' "$container")" >&2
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

echo "==> verifying the compose project name is unused"
if [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME")" ] \
    || docker network ls --filter "label=com.docker.compose.project=$PROJECT_NAME" --format '{{.ID}}' | grep -q .; then
    echo "FAIL: compose project '$PROJECT_NAME' already has containers or networks" >&2
    echo "      a restore must never join or alter an existing project; pass a fresh --project-name" >&2
    exit 2
fi

# ---------- disposable target preparation ----------

echo "==> preparing the disposable target"
install -d -m 700 "$DATA_ROOT/postgres"
CREATED_DATA=1
install -d -m 750 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability" "$DATA_ROOT/backups"
install -d -m 700 "$SECRETS_DIR"
CREATED_SECRETS=1
# Ownership by explicit uid needs root. On other hosts (Docker Desktop
# rehearsals, non-root operators) the chown is skipped with a note, matching
# prod-bootstrap.sh: container startup maps ownership there. Each writable
# directory belongs to exactly the service that writes it.
if [ "$(id -u)" -eq 0 ]; then
    chown -R 65534:65534 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability/prometheus" 2>/dev/null \
        || { install -d -m 750 "$DATA_ROOT/observability/prometheus"; chown -R 65534:65534 "$DATA_ROOT/observability/prometheus"; }
    chown -R 472:472 "$DATA_ROOT/observability/grafana" 2>/dev/null \
        || { install -d -m 750 "$DATA_ROOT/observability/grafana"; chown -R 472:472 "$DATA_ROOT/observability/grafana"; }
else
    echo "    chown skipped (not root; container startup handles ownership)"
fi

tar -xzf "$BACKUP_DIR/secrets.tar.gz" --strip-components 1 -C "$SECRETS_DIR"
chmod -R go-rwx "$SECRETS_DIR"
echo "    recovery material restored into $SECRETS_DIR"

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
$COMPOSE up -d --no-build postgres >/dev/null
for _ in $(seq 1 60); do
    if $COMPOSE exec -T postgres pg_isready -U tanzin -d tanzin >/dev/null 2>&1; then break; fi
    python3 -c 'import time; time.sleep(2)'
done
$COMPOSE exec -T postgres pg_isready -U tanzin -d tanzin >/dev/null

echo "==> restoring PostgreSQL"
$COMPOSE exec -T postgres pg_restore -U tanzin -d tanzin --no-owner --role=tanzin \
    < "$BACKUP_DIR/postgres.dump"

echo "==> restoring Navidrome state"
install -m 644 "$BACKUP_DIR/navidrome.db" "$DATA_ROOT/navidrome-data/navidrome.db"
if [ "$(id -u)" -eq 0 ]; then
    chown 65534:65534 "$DATA_ROOT/navidrome-data/navidrome.db"
else
    echo "    chown of navidrome.db skipped (not root)"
fi

# ---------- verification against the manifest ----------

# count_field and digest_field read the manifest through arguments only;
# paths never become Python source.
count_field() {
    python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); print(d[sys.argv[2]][sys.argv[3]])' \
        "$BACKUP_DIR/counts.json" "$1" "$2"
}

DRIFT=0
check_value() {
    local name="$1" got="$2" want="$3"
    if [ "$got" != "$want" ]; then
        echo "FAIL: restored $name '$got' != backup '$want'" >&2
        DRIFT=1
    else
        echo "    $name: matches"
    fi
}

echo "==> verifying restored PostgreSQL counts and digests"
GOT_USERS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from users')
GOT_USERS_DIGEST=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc "select md5(coalesce(string_agg(id::text, ',' order by id), '')) from users")
GOT_SESSIONS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from sessions')
GOT_SESSIONS_DIGEST=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc "select md5(coalesce(string_agg(id::text, ',' order by id), '')) from sessions")
GOT_EVENTS=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc 'select count(*) from play_events')
GOT_EVENTS_DIGEST=$($COMPOSE exec -T postgres psql -U tanzin -d tanzin -Atc "select md5(coalesce(string_agg(id::text, ',' order by id), '')) from play_events")
check_value "users count" "$GOT_USERS" "$(count_field postgres users)"
check_value "users digest" "$GOT_USERS_DIGEST" "$(count_field postgres_digests users)"
check_value "sessions count" "$GOT_SESSIONS" "$(count_field postgres sessions)"
check_value "sessions digest" "$GOT_SESSIONS_DIGEST" "$(count_field postgres_digests sessions)"
check_value "play_events count" "$GOT_EVENTS" "$(count_field postgres play_events)"
check_value "play_events digest" "$GOT_EVENTS_DIGEST" "$(count_field postgres_digests play_events)"

echo "==> verifying restored engine state"
# The count and digest run in a fresh navidrome container with the
# entrypoint overridden to sh (the image entrypoint is the navidrome
# binary) and the database copied to a writable path first: it carries the
# WAL journal mode, and SQLite cannot open a WAL database on a read-only
# mount because it must create the -shm/-wal sidecars even to read.
engine_query() {
    docker run --rm --network none --entrypoint sh -v "$DATA_ROOT/navidrome-data:/data:ro" deluan/navidrome:0.65.0 \
        -c "cp /data/navidrome.db /tmp/check.db && sqlite3 /tmp/check.db \"$1\"" 2>/dev/null || true
}
check_engine_value() {
    local name="$1" section="$2" key="$3" query="$4"
    local want got
    want=$(count_field "$section" "$key")
    if [ "$want" = "None" ]; then
        echo "    $name: not recorded in the backup manifest, skipping"
        return
    fi
    got=$(engine_query "$query")
    check_value "$name" "$got" "$want"
}
check_engine_value "playlists count" navidrome playlists "select count(*) from playlist"
check_engine_value "playlist entries" navidrome playlist_entries "select count(*) from playlist_tracks"
check_engine_value "likes count" navidrome starred "select count(*) from annotation where starred = 1"
# Engine digests hash the ordered concatenation host-side, exactly as
# prod-backup.sh records them: the sqlite3 build inside the engine image
# ships no md5 SQL function.
host_md5() {
    if command -v md5 >/dev/null 2>&1; then
        printf '%s' "$1" | md5 -q
    else
        printf '%s' "$1" | md5sum | cut -d' ' -f1
    fi
}
check_engine_digest() {
    local name="$1" key="$2" query="$3" want concat
    want=$(count_field navidrome_digests "$key")
    if [ "$want" = "None" ]; then
        echo "    $name: not recorded in the backup manifest, skipping"
        return
    fi
    concat=$(engine_query "$query")
    check_value "$name" "$(host_md5 "$concat")" "$want"
}
check_engine_digest "playlists digest" playlists \
    "select coalesce(group_concat(id, ','), '') from (select id from playlist order by id)"
check_engine_digest "likes digest" starred \
    "select coalesce(group_concat(user_id || ':' || item_id, ','), '') from (select user_id, item_id from annotation where starred = 1 order by user_id, item_id)"

if [ "$DRIFT" -eq 1 ]; then
    echo "restore verification FAILED" >&2
    RESTORE_FAILED=1
    exit 1
fi

echo "restore complete and verified."
echo "disposable project: $PROJECT_NAME (tear down with: docker compose -p $PROJECT_NAME -f $ROOT/compose.prod.yml --env-file $ENV_FILE down -v --remove-orphans)"
