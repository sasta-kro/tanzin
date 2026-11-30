#!/usr/bin/env bash
# Local-only bootstrap for the tanzin-inc01 Compose stack.
#
# This is a development/test workflow. It creates the Navidrome admin and two
# approved listener accounts (plus one deliberately unapproved account) and
# seeds the matching Tanzin identities in PostgreSQL. All credentials here are
# test-only values and must never be used in production.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE="docker compose"

echo "==> starting stack"
# Prepare the Navidrome data volume ownership before the container starts,
# because Navidrome runs as uid 65534 and a fresh named volume is root-owned.
$COMPOSE up -d postgres
$COMPOSE run --rm --user 0 --entrypoint sh navidrome -c 'mkdir -p /data && chown -R 65534:65534 /data'
$COMPOSE up -d --build --wait

echo "==> waiting for Navidrome to become ready"
for _ in $(seq 1 60); do
    if $COMPOSE exec -T navidrome navidrome user list >/dev/null 2>&1; then
        break
    fi
    sleep 1
done

# Navidrome has no user-creation REST API in the pinned release; the supported
# management interface is the `navidrome user` CLI, whose password prompt
# requires a terminal. expect drives the interactive prompts. The first user
# on a fresh database must be the admin, because the CLI requires an admin
# context for later commands.
navidrome_user_exists() {
    local username="$1"
    $COMPOSE exec -T navidrome navidrome user list 2>/dev/null \
        | awk -F, -v u="$username" 'NR > 1 && $2 == u { found = 1 } END { exit !found }'
}

create_navidrome_user() {
    local username="$1" password="$2" admin_flag=""
    [ "${3:-}" = "admin" ] && admin_flag="--admin"
    if navidrome_user_exists "$username"; then
        echo "    navidrome user $username exists"
        return
    fi
    echo "    creating navidrome user $username"
    expect -c "
        set timeout 30
        spawn docker compose exec navidrome navidrome user create $admin_flag -u $username
        expect \"Enter new password\"
        send -- \"$password\r\"
        expect \"Confirm new password\"
        send -- \"$password\r\"
        expect eof
    "
}

echo "==> provisioning Navidrome accounts (test-only credentials)"
create_navidrome_user admin 'tanzin-admin-local' admin
create_navidrome_user alice 'tanzin-alice-local'
create_navidrome_user bob 'tanzin-bob-local'
create_navidrome_user carol 'tanzin-carol-local'
create_navidrome_user dave 'tanzin-dave-local'
create_navidrome_user erin 'tanzin-erin-local'
if ! navidrome_user_exists admin; then
    echo "    FAIL: navidrome admin account missing" >&2
    exit 1
fi

echo "==> seeding Tanzin identities in PostgreSQL"
# The operator bootstrap is the controlled path for the first admin and the
# development fixtures. Dave and erin stay outside this seed: they are the
# invitation fixtures, and their Tanzin rows are created through the admin API
# and reset by the integration tests, mirroring the real onboarding flow.
# Seeded rows are previously activated accounts (active or disabled), so
# activated_at is set and their reenablement restores active status, matching
# the migration backfill applied to pre-existing databases.
$COMPOSE exec -T postgres psql -U tanzin -d tanzin -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO users (id, navidrome_username, display_name, role, status, activated_at) VALUES
    (gen_random_uuid(), 'admin', 'Tanzin Admin', 'admin', 'active', now()),
    (gen_random_uuid(), 'alice', 'Alice Listener', 'listener', 'active', now()),
    (gen_random_uuid(), 'bob', 'Bob Listener', 'listener', 'active', now()),
    (gen_random_uuid(), 'carol', 'Carol Unapproved', 'listener', 'disabled', now())
ON CONFLICT (navidrome_username) DO NOTHING;
SQL

echo "==> waiting for the library scan to expose fixture tracks"
deadline=$((SECONDS + 180))
probe() {
    local token cookie
    cookie=$(curl -fsS -D - -o /dev/null -X POST http://127.0.0.1:18080/api/v1/auth/login \
        -H 'Content-Type: application/json' \
        -H 'Origin: http://localhost:18080' \
        -d '{"username":"alice","password":"tanzin-alice-local"}' | tr -d '\r' | awk 'tolower($1)=="set-cookie:" {print $2}' | cut -d';' -f1)
    [ -n "$cookie" ] || return 1
    curl -fsS -H "Cookie: $cookie" 'http://127.0.0.1:18080/api/v1/search?q=Wool' | grep -q 'Wool and Neon'
}
while [ $SECONDS -lt $deadline ]; do
    if probe; then
        echo "    library is searchable"
        break
    fi
    sleep 2
done
if ! probe; then
    echo "    WARNING: fixture tracks not searchable yet; check navidrome scan status" >&2
fi

echo "==> bootstrap complete"
$COMPOSE ps
