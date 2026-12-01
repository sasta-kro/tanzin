#!/usr/bin/env bash
# Controlled upgrade and rollback for the Tanzin production stack.
#
#   scripts/prod-deploy.sh --env-file FILE deploy
#   scripts/prod-deploy.sh --env-file FILE rollback
#
# deploy:
#   1. runs the real preflight checks against the configured mounts and
#      secrets, and refuses to upgrade persistent data unless a complete,
#      checksum-valid backup exists
#   2. snapshots the image identifiers of the RUNNING pair (container
#      .Image, never the mutable :latest tags) into the state directory AND
#      protects the exact pair with rollback tags. A partial pair (one
#      service down) or a duplicated service (more than one container) is
#      refused before anything changes; a true first deploy with no running
#      pair has nothing to protect and proceeds
#   3. builds and applies the new release
#   4. gates on the API readiness probe; a failed gate reports the rollback
#      command and exits nonzero
#
# rollback:
#   re-tags the snapshotted image pair to latest and re-applies them. Both
#   images of the pair are validated to still exist BEFORE any tag moves;
#   a missing image fails closed with no rebuild attempted. Database schema
#   migrations are forward-only: rollback restores the previous IMAGES, not
#   the previous schema. If the failed release carried a migration, the
#   rolled-back services may refuse to start against the migrated database,
#   and the documented restore procedure against a pre-upgrade backup is
#   the recovery path, not this command.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE=""
COMMAND=""

while [ $# -gt 0 ]; do
    case "$1" in
        --env-file) ENV_FILE="${2:?}"; shift 2 ;;
        deploy|rollback) COMMAND="$1"; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
if [ -z "$ENV_FILE" ] || [ -z "$COMMAND" ]; then
    echo "usage: $0 --env-file FILE (deploy|rollback)" >&2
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

# Array form so paths with spaces survive every invocation unchanged.
COMPOSE=(docker compose -f "$ROOT/compose.prod.yml" --env-file "$ENV_FILE")
STATE_DIR="$TANZIN_DATA_ROOT/state"
install -d -m 700 "$STATE_DIR"

# service_containers prints the running container ids of one service of
# THIS compose project, one per line.
service_containers() {
    "${COMPOSE[@]}" ps -q "$1"
}

# load_running_pair records the running containers of both services and
# refuses ambiguous states before any change: a partial pair cannot prove
# what is actually serving, and a duplicated service means the running
# state already drifted from the intended single-instance pair. Plain
# while-read keeps this runnable on bash 3.2.
API_COUNT=0
NGINX_COUNT=0
API_CID=""
NGINX_CID=""
load_running_pair() {
    local line
    API_COUNT=0; API_CID=""
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        API_COUNT=$((API_COUNT + 1))
        API_CID="$line"
    done < <(service_containers api || true)
    NGINX_COUNT=0; NGINX_CID=""
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        NGINX_COUNT=$((NGINX_COUNT + 1))
        NGINX_CID="$line"
    done < <(service_containers nginx || true)
    if [ "$API_COUNT" -gt 1 ] || [ "$NGINX_COUNT" -gt 1 ]; then
        echo "FAIL: ambiguous running state: api=$API_COUNT nginx=$NGINX_COUNT containers." >&2
        echo "      Exactly one container per service is required; inspect with: ${COMPOSE[*]} ps" >&2
        exit 1
    fi
    if [ "$API_COUNT" -ne "$NGINX_COUNT" ]; then
        echo "FAIL: partial running pair: api=$API_COUNT nginx=$NGINX_COUNT containers." >&2
        echo "      A snapshot of a half-running stack cannot protect a rollback; bring the" >&2
        echo "      stack to a consistent state first." >&2
        exit 1
    fi
}

# snapshot writes the state file for the running pair, protects the exact
# images with rollback tags, and prints ONLY the file path on stdout (all
# logging goes to stderr).
snapshot() {
    local api_image nginx_image file
    api_image=$(docker inspect -f '{{.Image}}' "$API_CID")
    nginx_image=$(docker inspect -f '{{.Image}}' "$NGINX_CID")
    file="$STATE_DIR/deploy-$(date -u +%Y%m%d-%H%M%S).txt"
    {
        echo "# tanzin deploy snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)"
        echo "tanzin-prod-api ${api_image:-missing}"
        echo "tanzin-prod-nginx ${nginx_image:-missing}"
        echo "git $(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
    } > "$file"
    chmod 600 "$file"
    # Protect the exact running pair behind rollback tags: after the next
    # build re-tags latest, the previous images would be dangling and
    # prunable even though the snapshot still references them.
    docker tag "$api_image" tanzin-prod-api:rollback >/dev/null
    docker tag "$nginx_image" tanzin-prod-nginx:rollback >/dev/null
    echo "==> image snapshot written (running pair protected with :rollback tags)" >&2
    printf '%s\n' "$file"
}

has_persistent_data() {
    [ -n "$(ls -A "$TANZIN_DATA_ROOT/postgres" 2>/dev/null)" ] && return 0
    [ -n "$(ls -A "$TANZIN_DATA_ROOT/navidrome-data" 2>/dev/null)" ] && return 0
    return 1
}

# valid_prior_backup checks that the newest backup directory is complete
# (every artifact the restore requires) and passes its own checksum
# manifest, and prints the directory on stdout. The manifest format is
# verified first: a file with no parseable checksum line would otherwise
# make `shasum -c` succeed while verifying nothing.
valid_prior_backup() {
    local newest dir f
    newest=$(ls -1t "$TANZIN_DATA_ROOT/backups"/tanzin-backup-*/SHA256SUMS 2>/dev/null | head -1 || true)
    [ -n "$newest" ] || return 1
    dir="${newest%/SHA256SUMS}"
    for f in postgres.dump navidrome.db counts.json secrets.tar.gz environment.env SHA256SUMS; do
        [ -f "$dir/$f" ] || return 1
    done
    awk 'NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/ { exit 1 }' "$dir/SHA256SUMS" || return 1
    ( cd "$dir" && shasum -a 256 -c SHA256SUMS --quiet ) >/dev/null 2>&1 \
        || ( cd "$dir" && sha256sum -c SHA256SUMS --quiet ) >/dev/null 2>&1 \
        || return 1
    printf '%s\n' "$dir"
}

require_backup_before_upgrade() {
    if ! has_persistent_data; then
        echo "    no persistent data yet; a prior backup is not required"
        return
    fi
    local valid
    valid=$(valid_prior_backup || true)
    if [ -z "$valid" ]; then
        echo "FAIL: persistent data exists under $TANZIN_DATA_ROOT but no complete," >&2
        echo "      checksum-valid backup was found under $TANZIN_DATA_ROOT/backups." >&2
        echo "      An upgrade must be recoverable: run scripts/prod-backup.sh --env-file $ENV_FILE first." >&2
        exit 1
    fi
    echo "    persistent data found; valid prior backup: $valid"
}

wait_healthy() {
    echo "==> waiting for the API readiness probe"
    local deadline=$((SECONDS + 180))
    while [ $SECONDS -lt $deadline ]; do
        if "${COMPOSE[@]}" exec -T api wget -q -O /dev/null http://127.0.0.1:8080/readyz 2>/dev/null; then
            echo "    readyz ok"
            return 0
        fi
        python3 -c 'import time; time.sleep(5)'
    done
    return 1
}

case "$COMMAND" in
    deploy)
        echo "==> running preflight against the configured mounts and secrets"
        PREFLIGHT_CMD=("$ROOT/scripts/prod-preflight.sh"
            --data-root "$TANZIN_DATA_ROOT"
            --secrets-dir "$TANZIN_SECRETS_DIR")
        if [ -n "${TANZIN_MUSIC_DIR:-}" ]; then
            PREFLIGHT_CMD+=(--music-dir "$TANZIN_MUSIC_DIR")
        fi
        "${PREFLIGHT_CMD[@]}"

        require_backup_before_upgrade

        load_running_pair
        SNAPSHOT_PATH=""
        if [ "$API_COUNT" -eq 1 ]; then
            SNAPSHOT_PATH=$(snapshot)
        else
            echo "==> no running pair; first deploy proceeds without a snapshot" >&2
        fi

        echo "==> building and applying the new release"
        if ! "${COMPOSE[@]}" up -d --build; then
            echo "FAIL: compose up failed. The previous images are intact; roll back with: $0 --env-file $ENV_FILE rollback" >&2
            exit 1
        fi
        if ! wait_healthy; then
            echo "FAIL: the API did not become ready. Roll back with: $0 --env-file $ENV_FILE rollback" >&2
            echo "      Honest scope of the failure: the new images are running, and any" >&2
            echo "      forward-only schema migrations the failed release applied may still" >&2
            echo "      be in place. Rollback restores the previous images, not the previous" >&2
            echo "      schema; crossing a schema change requires the documented restore" >&2
            echo "      procedure against a pre-upgrade backup." >&2
            exit 1
        fi
        "${COMPOSE[@]}" ps
        if [ -n "$SNAPSHOT_PATH" ]; then
            echo "deploy complete. Snapshot: $SNAPSHOT_PATH"
        else
            echo "deploy complete (first deploy, no prior pair to snapshot)."
        fi
        ;;
    rollback)
        LATEST_SNAP=$(ls -1t "$STATE_DIR"/deploy-*.txt 2>/dev/null | head -1 || true)
        if [ -z "$LATEST_SNAP" ]; then
            echo "FAIL: no deploy snapshot under $STATE_DIR; nothing to roll back to" >&2
            exit 1
        fi
        echo "==> rolling back to $LATEST_SNAP"
        API_ID=$(awk '$1=="tanzin-prod-api"{print $2}' "$LATEST_SNAP")
        NGINX_ID=$(awk '$1=="tanzin-prod-nginx"{print $2}' "$LATEST_SNAP")
        if [ -z "$API_ID" ] || [ "$API_ID" = "missing" ] || [ -z "$NGINX_ID" ] || [ "$NGINX_ID" = "missing" ]; then
            echo "FAIL: the snapshot does not record a complete image pair; refusing to roll back a half-known state" >&2
            exit 1
        fi
        # Validate BOTH images before touching any tag: a half rollback
        # would pair an old api with a new nginx and prove nothing.
        for id in "$API_ID" "$NGINX_ID"; do
            if ! docker image inspect "$id" >/dev/null 2>&1; then
                echo "FAIL: image $id from the snapshot no longer exists locally." >&2
                echo "      No tag was changed. Restore the images (e.g. from the registry or" >&2
                echo "      by building the snapshotted commit) and rerun; the rollback tags" >&2
                echo "      tanzin-prod-api:rollback / tanzin-prod-nginx:rollback protect the pair" >&2
                echo "      while they are kept." >&2
                exit 1
            fi
        done
        docker tag "$API_ID" tanzin-prod-api:latest
        docker tag "$NGINX_ID" tanzin-prod-nginx:latest
        echo "    image pair restored to the snapshotted identifiers"
        "${COMPOSE[@]}" up -d --no-build
        if ! wait_healthy; then
            echo "FAIL: the rolled-back API did not become ready." >&2
            echo "      If the failed release carried a forward-only schema migration, the" >&2
            echo "      previous image may not start against the migrated database: use the" >&2
            echo "      documented restore procedure against a pre-upgrade backup." >&2
            exit 1
        fi
        echo "rollback complete (same-schema pair verified healthy)."
        echo "NOTE: schema migrations are forward-only. This command restored IMAGES."
        echo "      Crossing a schema change requires the restore procedure against a"
        echo "      backup taken before the upgrade."
        ;;
esac
