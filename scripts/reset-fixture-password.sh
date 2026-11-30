#!/usr/bin/env bash
# Operator password reset for a dedicated fixture account through the
# supported Navidrome CLI (navidrome user edit --set-password). Local test
# stack only; every password here is a test-only value.
#
# This is the engine half of the documented password-reset workflow. The
# Tanzin half is the admin credential-rotation endpoint, which revokes the
# account's sessions and closes logins that raced the upstream change.
#
# Usage: reset-fixture-password.sh <username> <new-password>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_PROJECT_DIR="$ROOT"
username="${1:?username required}"
password="${2:?password required}"

if [ "$(basename "$ROOT")" != "tanzin-inc01" ] && ! grep -q '^name: tanzin-inc01$' "$ROOT/compose.yml"; then
    echo "refusing to run outside the dedicated tanzin-inc01 compose project" >&2
    exit 1
fi

# The CLI prompts on the terminal; expect drives the interactive prompts.
expect -c "
    set timeout 30
    spawn docker compose -f $COMPOSE_PROJECT_DIR/compose.yml exec navidrome navidrome user edit -u $username --set-password
    expect \"Enter new password\"
    send -- \"$password\r\"
    expect \"Confirm new password\"
    send -- \"$password\r\"
    expect eof
"
echo "    password reset for $username"
