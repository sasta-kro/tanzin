#!/usr/bin/env bash
# Controlled upgrade and rollback for the Tanzin production stack.
#
#   scripts/prod-deploy.sh --env-file FILE deploy
#   scripts/prod-deploy.sh --env-file FILE rollback
#
# deploy:
#   1. runs the real preflight checks against the configured mounts and
#      secrets, and refuses to upgrade existing data unless a backup exists
#   2. snapshots the currently running image identifiers into
#      TANZIN_DATA_ROOT/state/deploy-<timestamp>.txt AND protects the exact
#      pair with rollback tags, so a later image prune cannot eat them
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

COMPOSE="docker compose -f $ROOT/compose.prod.yml --env-file $ENV_FILE"
STATE_DIR="$TANZIN_DATA_ROOT/state"
install -d -m 700 "$STATE_DIR"

image_id() {
    docker image inspect "$1" --format '{{.Id}}' 2>/dev/null || echo ""
}

snapshot() {
    local file="$STATE_DIR/deploy-$(date -u +%Y%m%d-%H%M%S).txt"
    local api_id nginx_id
    api_id=$(image_id tanzin-prod-api:latest)
    nginx_id=$(image_id tanzin-prod-nginx:latest)
    {
        echo "# tanzin deploy snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)"
        echo "tanzin-prod-api ${api_id:-missing}"
        echo "tanzin-prod-nginx ${nginx_id:-missing}"
        echo "git $(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
    } > "$file"
    chmod 600 "$file"
    # Protect the exact running pair behind rollback tags: after the next
    # build re-tags latest, the previous images would be dangling and
    # prunable even though the snapshot still references them.
    if [ -n "$api_id" ]; then docker tag "$api_id" tanzin-prod-api:rollback >/dev/null; fi
    if [ -n "$nginx_id" ]; then docker tag "$nginx_id" tanzin-prod-nginx:rollback >/dev/null; fi
    echo "==> image snapshot written: $file"
    echo "$file"
}

wait_healthy() {
    echo "==> waiting for the API readiness probe"
    local deadline=$((SECONDS + 180))
    while [ $SECONDS -lt $deadline ]; do
        if $COMPOSE exec -T api wget -q -O /dev/null http://127.0.0.1:8080/readyz 2>/dev/null; then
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
        PREFLIGHT_ARGS="--data-root $TANZIN_DATA_ROOT --secrets-dir $TANZIN_SECRETS_DIR"
        if [ -n "${TANZIN_MUSIC_DIR:-}" ]; then
            PREFLIGHT_ARGS="$PREFLIGHT_ARGS --music-dir $TANZIN_MUSIC_DIR"
        fi
        # Preflight failures are actionable on their own; abort before
        # building anything.
        "$ROOT/scripts/prod-preflight.sh" $PREFLIGHT_ARGS

        if [ -d "$TANZIN_DATA_ROOT/postgres" ] && [ -n "$(ls -A "$TANZIN_DATA_ROOT/postgres" 2>/dev/null)" ]; then
            if [ -z "$(ls -d "$TANZIN_DATA_ROOT/backups"/tanzin-backup-* 2>/dev/null)" ]; then
                echo "FAIL: existing PostgreSQL data but no backup under $TANZIN_DATA_ROOT/backups." >&2
                echo "      an upgrade must be recoverable: run scripts/prod-backup.sh --env-file $ENV_FILE first." >&2
                exit 1
            fi
            echo "    existing data found; at least one backup present"
        fi

        SNAP=$(snapshot)
        echo "==> building and applying the new release"
        if ! $COMPOSE up -d --build; then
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
        $COMPOSE ps
        echo "deploy complete (snapshot: $SNAP)."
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
        $COMPOSE up -d --no-build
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
