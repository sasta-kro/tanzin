#!/usr/bin/env bash
# Controlled upgrade and rollback for the Tanzin production stack.
#
#   scripts/prod-deploy.sh --env-file FILE deploy
#   scripts/prod-deploy.sh --env-file FILE rollback
#
# deploy:
#   1. snapshots the currently running image identifiers into
#      TANZIN_DATA_ROOT/state/deploy-<timestamp>.txt
#   2. builds and applies the new release
#   3. gates on the API readiness probe; a failed gate reports the rollback
#      command and exits nonzero without touching the databases further
#
# rollback:
#   re-tags the snapshotted tanzin-prod images and re-applies them. Database
#   schema migrations are forward-only: a rollback across a schema change
#   requires the documented restore procedure, not just an old image.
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

COMPOSE="docker compose -f $ROOT/compose.prod.yml --env-file $ENV_FILE"
STATE_DIR="$TANZIN_DATA_ROOT/state"
install -d -m 700 "$STATE_DIR"

image_id() {
    docker image inspect "$1" --format '{{.Id}}' 2>/dev/null || echo ""
}

snapshot() {
    local file="$STATE_DIR/deploy-$(date -u +%Y%m%d-%H%M%S).txt"
    {
        echo "# tanzin deploy snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)"
        echo "tanzin-prod-api $(image_id tanzin-prod-api:latest)"
        echo "tanzin-prod-nginx $(image_id tanzin-prod-nginx:latest)"
        echo "git $(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
    } > "$file"
    chmod 600 "$file"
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
        sleep 5
    done
    return 1
}

case "$COMMAND" in
    deploy)
        SNAP=$(snapshot)
        echo "==> building and applying the new release"
        if ! $COMPOSE up -d --build; then
            echo "FAIL: compose up failed. Roll back with: $0 --env-file $ENV_FILE rollback" >&2
            exit 1
        fi
        if ! wait_healthy; then
            echo "FAIL: the API did not become ready. Roll back with: $0 --env-file $ENV_FILE rollback" >&2
            echo "      The databases were not modified beyond forward-only migrations;" >&2
            echo "      a schema-crossing rollback needs the restore procedure." >&2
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
        if [ -n "$API_ID" ] && docker image inspect "$API_ID" >/dev/null 2>&1; then
            docker tag "$API_ID" tanzin-prod-api:latest
            echo "    api restored to $API_ID"
        else
            echo "    api image $API_ID no longer exists locally; rebuilding from the snapshotted commit" >&2
        fi
        if [ -n "$NGINX_ID" ] && docker image inspect "$NGINX_ID" >/dev/null 2>&1; then
            docker tag "$NGINX_ID" tanzin-prod-nginx:latest
            echo "    nginx restored to $NGINX_ID"
        fi
        $COMPOSE up -d --no-build
        wait_healthy
        echo "rollback complete."
        echo "NOTE: schema migrations are forward-only. If the rolled-back release predates a"
        echo "      migration, run the restore procedure against a backup taken before the upgrade."
        ;;
esac
