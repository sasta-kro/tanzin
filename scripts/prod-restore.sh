#!/usr/bin/env bash
# Restore rehearsal and recovery for the Tanzin production stack.
#
#   scripts/prod-restore.sh --backup-dir DIR --data-root DIR --secrets-dir DIR
#                           [--project-name NAME] [--rehearsal] [--keep-on-failure]
#
# Safety properties, verified by the rehearsal:
#   - every recovery input is validated BEFORE anything is written: the
#     exact expected file set with a complete checksum manifest, the dump's
#     readability, the manifest's structure, the SQLite database's
#     readability, and a recovery archive that contains exactly the
#     expected regular secret files (no links, no traversal, no extras)
#   - every Docker guard fails closed: an unreachable daemon or a failing
#     inspect aborts the restore instead of silently skipping a check
#   - the restore never joins an existing Compose project and its throwaway
#     PostgreSQL runs from a minimal standalone Compose file with no
#     network at all (network_mode: none), so the fixed production subnets
#     can never collide with a running stack
#   - the target data root and secrets dir must each be empty or
#     nonexistent, must not overlap each other, and must not overlap the
#     mount of any running container in either direction (ancestor or
#     descendant), compared by path component after physical resolution
#   - the restored databases are compared against the backup's counts AND
#     content digests; a nonzero exit reports any drift
#   - on failure nothing is deleted by default, so a real recovery keeps
#     its evidence and restored secret material. Automatic teardown happens
#     only with --rehearsal, only for directories this invocation created
#     and resources carrying this invocation's project label, and only
#     once this invocation started its own stack
#
# The disposable stack exists to VERIFY the restored databases. Promoting
# verified data into a full production-shaped stack is a separate operator
# step: stop the production stack, point the env file's TANZIN_DATA_ROOT
# and TANZIN_SECRETS_DIR at the restored layout, and deploy with
# scripts/prod-deploy.sh.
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

# Directories this invocation created and whether its own stack started:
# only these ever get torn down, and only under --rehearsal on failure.
CREATED_DATA=0
CREATED_SECRETS=0
STACK_STARTED=0
RESTORE_EXIT=0

cleanup() {
    if [ "$RESTORE_EXIT" -ne 0 ] && [ "$REHEARSAL" -eq 1 ] && [ "$KEEP_ON_FAILURE" -eq 0 ]; then
        echo "==> restore failed: removing this invocation's disposable rehearsal target and stack (--rehearsal)"
        if [ "$STACK_STARTED" -eq 1 ]; then
            docker compose -p "$PROJECT_NAME" -f "$RESTORE_COMPOSE_FILE" \
                down -v --remove-orphans >/dev/null 2>&1 || true
            # Belt and braces: force-remove anything carrying this project's
            # label BEFORE deleting a target its postgres might still write.
            docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" | while read -r cid; do
                [ -n "$cid" ] && docker rm -f "$cid" >/dev/null 2>&1 || true
            done
        fi
        [ "$CREATED_DATA" -eq 1 ] && rm -rf "$DATA_ROOT"
        [ "$CREATED_SECRETS" -eq 1 ] && rm -rf "$SECRETS_DIR"
    else
        echo "==> leaving the stack and target in place for inspection (project: $PROJECT_NAME)"
        if [ "$RESTORE_EXIT" -ne 0 ]; then
            echo "    nothing was auto-removed: teardown is opt-in via --rehearsal"
            echo "    remove manually: docker compose -p $PROJECT_NAME -f <restore compose file> down -v --remove-orphans"
        fi
    fi
}
trap 'RESTORE_EXIT=$?; cleanup' EXIT

# The standalone compose file is generated once the target exists; the
# cleanup handler tolerates it being unset on early exits.
RESTORE_COMPOSE_FILE=""

# ---------- validation of the recovery inputs, before any write ----------

EXPECTED_ARTIFACTS=(postgres.dump navidrome.db counts.json secrets.tar.gz environment.env)
EXPECTED_SECRETS=(postgres_password tanzin_database_url navidrome.env grafana_admin_password tunnel_token)

echo "==> validating the backup inputs"
for required in "${EXPECTED_ARTIFACTS[@]}" SHA256SUMS; do
    if [ ! -f "$BACKUP_DIR/$required" ]; then
        echo "FAIL: $BACKUP_DIR is missing $required" >&2
        echo "      backups produced by prod-backup.sh always carry it; refuse to restore an incomplete backup" >&2
        exit 2
    fi
done

echo "==> verifying the checksum manifest covers exactly the expected files"
# Every required artifact must appear exactly once, no duplicates, no
# unexpected names, and every line must be a well-formed 64-hex digest: a
# manifest that does not describe its own directory completely, or one with
# no parseable checksum line, cannot prove the archive intact.
MANIFEST_NAMES=$(awk 'NF {print $2}' "$BACKUP_DIR/SHA256SUMS" | sort)
WANT_NAMES=$(printf '%s\n' "${EXPECTED_ARTIFACTS[@]}" | sort)
if [ "$MANIFEST_NAMES" != "$WANT_NAMES" ] \
    || [ "$(printf '%s\n' "${EXPECTED_ARTIFACTS[@]}" | sort -u | wc -l | tr -d ' ')" != "5" ] \
    || [ "$(wc -l < "$BACKUP_DIR/SHA256SUMS" | tr -d ' ')" != "5" ]; then
    echo "FAIL: SHA256SUMS does not list exactly ${EXPECTED_ARTIFACTS[*]}" >&2
    exit 2
fi
awk 'NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/ { exit 1 }' "$BACKUP_DIR/SHA256SUMS" || {
    echo "FAIL: SHA256SUMS contains a malformed checksum line" >&2
    exit 2
}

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

echo "==> verifying the engine database is readable"
# WAL mode forbids opening the file on a read-only mount, so the check
# copies it to the container's writable layer first, exactly like the
# count queries later.
if ! docker run --rm --network none --entrypoint sh -v "$BACKUP_DIR:/backup:ro" deluan/navidrome:0.65.0 \
        -c "cp /backup/navidrome.db /tmp/check.db && sqlite3 /tmp/check.db 'pragma quick_check' | grep -qx ok" 2>/dev/null; then
    echo "FAIL: the SQLite database in the backup does not pass quick_check; refusing to touch the target" >&2
    exit 2
fi
echo "    engine database readable"

echo "==> verifying the recovery archive contains exactly the expected regular files"
# Listing shape: one top-level directory plus dir/name entries. Anything
# else (extra files, directories, symlinks, hardlinks, absolute or
# traversing paths) is refused: the archive is extracted into the secrets
# target, so it must never be able to place or follow anything unexpected.
TAR_LISTING=$(docker run --rm --network none -v "$BACKUP_DIR/secrets.tar.gz:/arc.tar.gz:ro" postgres:17.12-alpine \
    tar -tvf /arc.tar.gz 2>/dev/null) || {
    echo "FAIL: secrets.tar.gz is not a readable archive; refusing to touch the target" >&2
    exit 2
}
ARCHIVE_DIR=$(printf '%s\n' "$TAR_LISTING" | awk 'NR==1 {name=$NF; sub(/\/$/, "", name); print name}')
# The listing travels through a file path, never stdin: the program itself
# is supplied through the heredoc, which is python's stdin as well.
LISTING_FILE=$(mktemp "${TMPDIR:-/tmp}/restore-archive-listing.XXXXXX")
printf '%s\n' "$TAR_LISTING" > "$LISTING_FILE"
if ! python3 - "$ARCHIVE_DIR" "$LISTING_FILE" "${EXPECTED_SECRETS[@]}" <<'PYEOF'
import sys
archive_dir, listing_path = sys.argv[1], sys.argv[2]
expected = set(sys.argv[3:])
seen = set()
for line in open(listing_path):
    line = line.rstrip("\n")
    if not line:
        continue
    fields = line.split()
    perms, name = fields[0], fields[-1]
    if name == archive_dir or name == archive_dir + "/":
        continue
    if perms[0] != "-":
        raise SystemExit(f"non-regular archive entry: {name}")
    prefix = archive_dir + "/"
    if not name.startswith(prefix):
        raise SystemExit(f"entry outside the archive directory: {name}")
    base = name[len(prefix):]
    if base.startswith("/") or ".." in base.split("/") or "/" in base:
        raise SystemExit(f"unexpected archive entry shape: {name}")
    if base not in expected:
        raise SystemExit(f"unexpected archive entry: {base}")
    seen.add(base)
missing = expected - seen
if missing:
    raise SystemExit(f"missing expected secret files: {sorted(missing)}")
PYEOF
then
    rm -f "$LISTING_FILE"
    echo "FAIL: secrets.tar.gz does not contain exactly the expected regular secret files" >&2
    exit 2
fi
rm -f "$LISTING_FILE"
echo "    recovery material archive verified"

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
# Guard commands fail closed: an unreachable daemon aborts the restore
# rather than skipping every container check.
RUNNING_CONTAINERS=$(docker ps -q) || {
    echo "FAIL: docker is not reachable; every mount guard depends on it" >&2
    exit 2
}
for container in $RUNNING_CONTAINERS; do
    MOUNT_SOURCES=$(docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "$container") || {
        echo "FAIL: cannot inspect container $container; aborting instead of skipping its mounts" >&2
        exit 2
    }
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
    done <<< "$MOUNT_SOURCES"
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
EXISTING_PROJECT_CONTAINERS=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME") || {
    echo "FAIL: docker is not reachable; cannot prove the project name unused" >&2
    exit 2
}
EXISTING_PROJECT_NETWORKS=$(docker network ls --filter "label=com.docker.compose.project=$PROJECT_NAME" --format '{{.ID}}') || {
    echo "FAIL: docker is not reachable; cannot prove the project name unused" >&2
    exit 2
}
if [ -n "$EXISTING_PROJECT_CONTAINERS" ] || [ -n "$EXISTING_PROJECT_NETWORKS" ]; then
    echo "FAIL: compose project '$PROJECT_NAME' already has containers or networks" >&2
    echo "      a restore must never join or alter an existing project; pass a fresh --project-name" >&2
    exit 2
fi

# ---------- disposable target preparation ----------

echo "==> preparing the disposable target"
install -d -m 700 "$DATA_ROOT/postgres"
CREATED_DATA=1
install -d -m 750 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability/prometheus" \
    "$DATA_ROOT/observability/grafana" "$DATA_ROOT/backups"
install -d -m 700 "$SECRETS_DIR"
CREATED_SECRETS=1
# Ownership by explicit uid needs root. On other hosts (Docker Desktop
# rehearsals, non-root operators) the chown is skipped with a note, matching
# prod-bootstrap.sh: container startup maps ownership there. Each writable
# directory belongs to exactly the service that writes it, and extraction
# keeps the archive's modes (owner-only), so the restored secret files stay
# unreadable to group and world.
if [ "$(id -u)" -eq 0 ]; then
    chown -R 65534:65534 "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability/prometheus"
    chown -R 472:472 "$DATA_ROOT/observability/grafana"
else
    echo "    chown skipped (not root; container startup handles ownership)"
fi

tar -xzf "$BACKUP_DIR/secrets.tar.gz" --strip-components 1 -C "$SECRETS_DIR"
chmod -R go-rwx "$SECRETS_DIR"
echo "    recovery material restored into $SECRETS_DIR"

install -m 644 "$BACKUP_DIR/navidrome.db" "$DATA_ROOT/navidrome-data/navidrome.db"
if [ "$(id -u)" -eq 0 ]; then
    chown 65534:65534 "$DATA_ROOT/navidrome-data/navidrome.db"
    echo "    engine database placed (mode 644, uid 65534)"
else
    echo "    engine database placed (mode 644)"
fi

# Standalone throwaway PostgreSQL, generated for this invocation. It joins
# NO network at all (network_mode: none), so the fixed production subnets
# in compose.prod.yml can never collide with a running stack, and nothing
# is exposed. Verification of the restored databases is all this stack
# does; promoting verified data into the full production-shaped stack is a
# separate operator step (see the header).
MUSIC_DIR="$DATA_ROOT/music-empty"
install -d -m 755 "$MUSIC_DIR"
RESTORE_COMPOSE_FILE="$DATA_ROOT/restore-compose.yml"
yaml_escape() { printf '%s' "$1" | sed "s/'/''/g"; }
cat > "$RESTORE_COMPOSE_FILE" <<EOF
# Generated by prod-restore.sh for one disposable verification run.
name: $(yaml_escape "$PROJECT_NAME")
services:
  postgres:
    image: postgres:17.12-alpine
    network_mode: none
    environment:
      POSTGRES_USER: tanzin
      POSTGRES_DB: tanzin
      POSTGRES_PASSWORD_FILE: /run/secrets/postgres_password
    secrets:
      - postgres_password
    volumes:
      - '$(yaml_escape "$DATA_ROOT")/postgres:/var/lib/postgresql/data'
secrets:
  postgres_password:
    file: '$(yaml_escape "$SECRETS_DIR")/postgres_password'
EOF
chmod 600 "$RESTORE_COMPOSE_FILE"

echo "==> starting the disposable postgres (standalone, no network)"
STACK_STARTED=1
docker compose -p "$PROJECT_NAME" -f "$RESTORE_COMPOSE_FILE" up -d --no-build >/dev/null
for _ in $(seq 1 60); do
    if docker compose -p "$PROJECT_NAME" -f "$RESTORE_COMPOSE_FILE" exec -T postgres pg_isready -U tanzin -d tanzin >/dev/null 2>&1; then break; fi
    python3 -c 'import time; time.sleep(2)'
done
docker compose -p "$PROJECT_NAME" -f "$RESTORE_COMPOSE_FILE" exec -T postgres pg_isready -U tanzin -d tanzin >/dev/null

echo "==> restoring PostgreSQL"
# --exit-on-error: a malformed dump must fail the restore at the first
# error instead of leaving a partially applied schema behind.
docker compose -p "$PROJECT_NAME" -f "$RESTORE_COMPOSE_FILE" exec -T postgres \
    pg_restore -U tanzin -d tanzin --no-owner --role=tanzin --exit-on-error \
    < "$BACKUP_DIR/postgres.dump"

# ---------- verification against the manifest ----------

# count_field reads the manifest through arguments only; paths never become
# Python source.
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

PGEXEC() { docker compose -p "$PROJECT_NAME" -f "$RESTORE_COMPOSE_FILE" exec -T postgres psql -U tanzin -d tanzin -Atc "$1"; }

echo "==> verifying restored PostgreSQL counts and digests"
GOT_USERS=$(PGEXEC 'select count(*) from users')
GOT_USERS_DIGEST=$(PGEXEC "select md5(coalesce(string_agg(id::text, ',' order by id), '')) from users")
GOT_SESSIONS=$(PGEXEC 'select count(*) from sessions')
GOT_SESSIONS_DIGEST=$(PGEXEC "select md5(coalesce(string_agg(id::text, ',' order by id), '')) from sessions")
GOT_EVENTS=$(PGEXEC 'select count(*) from play_events')
GOT_EVENTS_DIGEST=$(PGEXEC "select md5(coalesce(string_agg(id::text, ',' order by id), '')) from play_events")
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
# Digests hash the ordered concatenation host-side, exactly as
# prod-backup.sh records them: the sqlite3 build inside the engine image
# ships no md5 SQL function.
host_md5() {
    if command -v md5 >/dev/null 2>&1; then
        printf '%s' "$1" | md5 -q
    else
        printf '%s' "$1" | md5sum | cut -d' ' -f1
    fi
}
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
check_engine_value "playlists count" navidrome playlists "select count(*) from playlist"
check_engine_value "playlist entries" navidrome playlist_entries "select count(*) from playlist_tracks"
check_engine_value "likes count" navidrome starred "select count(*) from annotation where starred = 1"
check_engine_digest "playlists digest" playlists \
    "select coalesce(group_concat(id, ','), '') from (select id from playlist order by id)"
check_engine_digest "likes digest" starred \
    "select coalesce(group_concat(user_id || ':' || item_id, ','), '') from (select user_id, item_id from annotation where starred = 1 order by user_id, item_id)"

if [ "$DRIFT" -eq 1 ]; then
    echo "restore verification FAILED" >&2
    exit 1
fi

echo "restore complete and verified."
echo "disposable project: $PROJECT_NAME (tear down with: docker compose -p $PROJECT_NAME -f $RESTORE_COMPOSE_FILE down -v --remove-orphans)"
echo "PROMOTION: the restored databases are verified only. Promoting them into the full"
echo "           production stack is a separate step: stop production, point the env file at"
echo "           this data root and secrets dir, and run scripts/prod-deploy.sh."
