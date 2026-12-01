#!/usr/bin/env bash
# One-time secret and directory provisioning for the Tanzin production
# stack. Run once on the Fedora guest as root (or with sudo for the
# directory tree), then never again unless a secret must be rotated.
#
#   scripts/prod-bootstrap.sh --data-root DIR --secrets-dir DIR [--music-dir DIR]
#
# What it does:
#   - creates the persistent layout of spec section 8.2 with per-service
#     ownership (engine 65534, Prometheus 65534, Grafana 472)
#   - generates the secret files that are absent, each with fresh random
#     values (openssl rand -hex: no URL-reserved characters) and owned by
#     the container uid that reads it, mode 400
#   - assembles the database URL from the ACTUAL PostgreSQL password in
#     force, existing or fresh, with reserved characters percent-encoded
#   - never touches a secret file that already exists: rotation is
#     per-secret, by removing exactly that file and rerunning. Blanket
#     rotation of live database, encryption or tunnel credentials is
#     deliberately not offered.
#
# Compose file-source secrets are plain bind mounts: the container sees the
# file's real uid/gid/mode. Owner-only mode plus per-consumer ownership is
# what makes each secret readable by exactly its service. This script never
# starts containers and never contacts remote services.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_ROOT=""
SECRETS_DIR=""
MUSIC_DIR=""

while [ $# -gt 0 ]; do
    case "$1" in
        --data-root) DATA_ROOT="${2:?}"; shift 2 ;;
        --secrets-dir) SECRETS_DIR="${2:?}"; shift 2 ;;
        --music-dir) MUSIC_DIR="${2:?}"; shift 2 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "$DATA_ROOT" ] || [ -z "$SECRETS_DIR" ]; then
    echo "usage: $0 --data-root DIR --secrets-dir DIR [--music-dir DIR]" >&2
    exit 2
fi

# Container uids that read each secret or directory. The engine reads its
# settings through env_file, which the Compose daemon reads host-side, so
# navidrome.env stays root-owned.
POSTGRES_UID=70
API_UID=65532
GRAFANA_UID=472
CLOUDFLARED_UID=65532
ENGINE_UID=65534

chown_if_root() {
    local uid="$1"
    shift
    if [ "$(id -u)" -eq 0 ]; then
        chown -R "$uid:$uid" "$@"
    else
        echo "    chown to $uid skipped (not root; Docker Desktop maps bind-mount ownership itself)"
    fi
}

echo "==> creating persistent layout under $DATA_ROOT"
install -d -m 755 "$DATA_ROOT"
install -d -m 750 "$DATA_ROOT/postgres" "$DATA_ROOT/backups"
install -d -m 750 "$DATA_ROOT/navidrome-data"
install -d -m 750 "$DATA_ROOT/observability/prometheus" "$DATA_ROOT/observability/grafana"
# Each writable directory belongs to exactly the service that writes it:
# the engine and Prometheus run as 65534, Grafana as 472. PostgreSQL
# (alpine image, uid 70) chowns its own data directory at first start.
chown_if_root "$ENGINE_UID" "$DATA_ROOT/navidrome-data" "$DATA_ROOT/observability/prometheus"
chown_if_root "$GRAFANA_UID" "$DATA_ROOT/observability/grafana"
if [ -n "$MUSIC_DIR" ]; then
    install -d -m 755 "$MUSIC_DIR"
    echo "    music directory: $MUSIC_DIR (fill it before the first start; preflight checks it)"
fi

echo "==> provisioning secrets under $SECRETS_DIR"
# Mode 751: the directory stays root-owned and listable only by root, while
# the nonroot services can traverse to their own file. Re-applying on an
# existing directory keeps the mode from drifting.
install -d -m 751 "$SECRETS_DIR" 2>/dev/null || chmod 751 "$SECRETS_DIR"

write_secret() {
    local name="$1" content="$2" owner_uid="$3"
    local path="$SECRETS_DIR/$name"
    printf '%s' "$content" > "$path"
    chmod 400 "$path"
    if [ "$(id -u)" -eq 0 ]; then
        chown "$owner_uid:$owner_uid" "$path"
    fi
    echo "    $name written (mode 400, owner $owner_uid)"
}

existing_secret() {
    [ -s "$SECRETS_DIR/$1" ]
}

# PostgreSQL role password. Fresh values are hex so the embedded URL never
# needs escaping; an operator-chosen replacement may contain reserved
# characters, which urlencode below handles.
if existing_secret postgres_password; then
    POSTGRES_PASSWORD="$(head -n 1 "$SECRETS_DIR/postgres_password" | tr -d '[:space:]')"
    echo "    postgres_password exists, keeping it (remove that one file to rotate)"
else
    POSTGRES_PASSWORD="$(openssl rand -hex 32)"
    write_secret postgres_password "$POSTGRES_PASSWORD"$'\n' "$POSTGRES_UID"
fi

# percent-encode a value for embedding in the URL userinfo slot.
urlencode() {
    local string="$1" out="" c i
    for ((i = 0; i < ${#string}; i++)); do
        c="${string:i:1}"
        case "$c" in
            [a-zA-Z0-9.~_-]) out+="$c" ;;
            *) printf -v c '%%%02X' "'$c"; out+="$c" ;;
        esac
    done
    printf '%s' "$out"
}

# The URL always embeds the password actually in force, so recreating the
# file after a password rotation can never desynchronize the pair.
if existing_secret tanzin_database_url; then
    echo "    tanzin_database_url exists, keeping it (remove that one file to rebuild from the current password)"
else
    write_secret tanzin_database_url \
        "postgres://tanzin:$(urlencode "$POSTGRES_PASSWORD")@postgres:5432/tanzin?sslmode=disable"$'\n' \
        "$API_UID"
fi

if existing_secret grafana_admin_password; then
    echo "    grafana_admin_password exists, keeping it (remove that one file to rotate)"
else
    write_secret grafana_admin_password "$(openssl rand -hex 24)"$'\n' "$GRAFANA_UID"
fi

if existing_secret navidrome.env; then
    echo "    navidrome.env exists, keeping it (remove that one file to regenerate with a fresh encryption key)"
else
    ENCRYPTION_KEY="$(openssl rand -hex 32)"
    write_secret navidrome.env "$(cat <<EOF
# Generated by prod-bootstrap.sh. Never commit; contains the encryption key.
ND_MUSICFOLDER=/music
ND_DATAFOLDER=/data
ND_PORT=4533
ND_EXTAUTH_TRUSTEDSOURCES=172.31.0.10/32
ND_EXTAUTH_USERHEADER=Remote-User
ND_PASSWORDENCRYPTIONKEY=${ENCRYPTION_KEY}
ND_ENABLEUSEREDITING=false
ND_ENABLESHARING=false
ND_ENABLEEXTERNALSERVICES=false
ND_ENABLETRANSCODINGCONFIG=true
ND_LOGLEVEL=info
ND_TRANSCODINGCACHESIZE=1GB
ND_ENABLETRANSCODINGCANCELLATION=true
EOF
)" "$(id -u)"
    chmod 600 "$SECRETS_DIR/navidrome.env"
    echo "    navidrome.env mode 600 root-owned (read by the Compose daemon, never mounted into a container)"
fi

# The tunnel token cannot be generated locally: the operator creates the
# tunnel in the Cloudflare dashboard (or with cloudflared login/create) and
# pastes the connector token here. A random placeholder keeps the file shape
# valid so compose resolution works before the real token arrives.
if existing_secret tunnel_token; then
    echo "    tunnel_token exists, keeping it (remove that one file to clear a placeholder)"
else
    write_secret tunnel_token "$(openssl rand -hex 32)"$'\n' "$CLOUDFLARED_UID"
    cat >&2 <<'EOF'
    WARNING: tunnel_token currently holds a random placeholder.
    Replace it with the real Cloudflare connector token before exposing the
    service. cloudflared will fail to register until then (fail-closed).
EOF
fi

echo "==> summary"
cat <<EOF
    data root:      $DATA_ROOT
    secrets dir:    $SECRETS_DIR (mode 751, files mode 400 owned by their reader)
    next steps:
      1. scripts/prod-preflight.sh --data-root $DATA_ROOT --secrets-dir $SECRETS_DIR ${MUSIC_DIR:+--music-dir $MUSIC_DIR }
      2. copy .env.production.example and set the paths and public origin
      3. place the real Cloudflare tunnel token in $SECRETS_DIR/tunnel_token
      4. scripts/prod-deploy.sh --env-file <env file> deploy
EOF
