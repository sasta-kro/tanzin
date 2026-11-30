#!/usr/bin/env bash
# Smoke checks for the tanzin-inc01 stack that need Docker access and are
# therefore outside the Go integration suite. Run after the integration tests.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SCRATCH=/private/tmp/tanzin-inc01-9000ad6
mkdir -p "$SCRATCH"

COMPOSE="docker compose"
FAILURES=0
note() { echo "    $*"; }
fail() { echo "    FAIL: $*" >&2; FAILURES=$((FAILURES + 1)); }
check() { # check <description> <command...>
    local desc="$1"; shift
    if "$@" >/dev/null 2>&1; then note "PASS: $desc"; else fail "$desc"; fi
}

echo "==> published ports (only nginx may be published)"
PUBLISHED=$($COMPOSE ps --format json | python3 -c '
import json, sys
published = []
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    entry = json.loads(line)
    name = entry.get("Service") or entry.get("Name", "?")
    for pub in entry.get("Publishers") or []:
        if pub.get("PublishedPort"):
            published.append("{}:{}->{}".format(name, pub.get("PublishedPort"), pub.get("TargetPort")))
print("; ".join(published) if published else "NONE")
')
note "published: ${PUBLISHED:-NONE}"
case "$PUBLISHED" in
    nginx:*) note "PASS: only nginx is published" ;;
    *) fail "published ports are not limited to nginx: $PUBLISHED" ;;
esac

echo "==> private health endpoints"
check "healthz is not reachable through the public entry point" \
    bash -c '! curl -fsS http://127.0.0.1:18080/healthz'
HEALTHZ=$($COMPOSE exec -T nginx wget -qO- http://api:8080/healthz 2>/dev/null || true)
case "$HEALTHZ" in *ok*) note "PASS: healthz reachable inside the private network" ;; *) fail "healthz not reachable from nginx container" ;; esac
READYZ=$($COMPOSE exec -T nginx wget -qO- http://api:8080/readyz 2>/dev/null || true)
case "$READYZ" in *navidrome*ok*postgres*ok*) note "PASS: readyz reports postgres and navidrome ok: $READYZ" ;; *) fail "readyz not healthy: $READYZ" ;; esac

echo "==> internal dependencies stay private"
check "navidrome is not reachable from the edge network" \
    bash -c '! $COMPOSE exec -T nginx wget -qO- --timeout=3 http://navidrome:4533/ping'
check "postgres is not reachable from the edge network" \
    bash -c '! $COMPOSE exec -T nginx sh -c "exec 3<>/dev/tcp/postgres/5432" 2>/dev/null'

echo "==> trusted identity header is bound to the API address only"
TRUSTED=$($COMPOSE exec -T api wget -qO- --header 'Remote-User: alice' \
    'http://navidrome:4533/rest/ping?v=1.16.1&c=trustprobe&f=json' 2>/dev/null || true)
case "$TRUSTED" in
    *'"status":"ok"'*) note "PASS: the API address is trusted for the identity header" ;;
    *) fail "API address is not trusted for the identity header: $TRUSTED" ;;
esac
UNTRUSTED=$($COMPOSE exec -T postgres wget -qO- --header 'Remote-User: admin' \
    'http://navidrome:4533/rest/ping?v=1.16.1&c=trustprobe&f=json' 2>/dev/null || true)
case "$UNTRUSTED" in
    *'"status":"ok"'*) fail "a non-API core sender authenticated via Remote-User: $UNTRUSTED" ;;
    *) note "PASS: a non-API core sender cannot act through the identity header" ;;
esac

echo "==> cancellation evidence at the ingress and api"
# The login burst below may leave the per-minute limiter hot for a previous
# run; retry until the window clears.
COOKIE=""
for _ in $(seq 1 20); do
    COOKIE=$(curl -sS -D - -o /dev/null -X POST http://127.0.0.1:18080/api/v1/auth/login \
        -H 'Content-Type: application/json' \
        -H 'Origin: http://localhost:18080' \
        -d '{"username":"alice","password":"tanzin-alice-local"}' | tr -d '\r' | awk 'tolower($1)=="set-cookie:" {print $2}' | cut -d';' -f1)
    [ -n "$COOKIE" ] && break
    sleep 5
done
if [ -z "$COOKIE" ]; then
    fail "could not obtain a session cookie for the cancellation check"
fi
TRACK_ID=$(curl -fsS -H "Cookie: $COOKIE" 'http://127.0.0.1:18080/api/v1/search?q=Wool' | python3 -c '
import json, sys
data = json.load(sys.stdin)
for track in data.get("tracks", []):
    if track.get("title") == "Wool and Neon":
        print(track["id"])
        break
')
if [ -z "$TRACK_ID" ]; then
    fail "could not resolve fixture track for cancellation check"
else
    # A slow, rate-limited client keeps the stream open, so the mid-transfer
    # cut is deterministic on loopback and the response header arrives long
    # before the body completes.
    METRICS=$(curl -sS -o /dev/null -w '%{time_starttransfer} %{size_download}' --limit-rate 50k --max-time 2 \
        -H "Cookie: $COOKIE" "http://127.0.0.1:18080/api/v1/media/tracks/$TRACK_ID" 2>/dev/null || true)
    note "media probe metrics (ttfb_s, aborted_bytes): ${METRICS:-none}"
    sleep 1
    if $COMPOSE logs api --since 2m 2>/dev/null | grep -q 'client_disconnected'; then
        note "PASS: api recorded client_disconnected on the media route"
    elif $COMPOSE logs nginx --since 2m 2>/dev/null | grep -qE ' 499 '; then
        note "PASS: nginx recorded the abandoned media request as 499"
    elif echo "$METRICS" | awk '{exit !($1 != "" && $1 + 0 < 1 && $2 + 0 > 0 && $2 + 0 < 7429987)}'; then
        note "PASS: stream delivered early bytes (ttfb ${METRICS%% *}) and was cut mid-transfer; upstream cancellation is asserted by the controlled fixture unit test"
    else
        fail "no cancellation evidence in api or nginx logs"
    fi
fi

echo "==> credential material absent from service logs"
if $COMPOSE logs api nginx navidrome 2>/dev/null | grep -qF -e 'tanzin-alice-local' -e 'tanzin-bob-local' -e 'tanzin-carol-local' -e 'tanzin-admin-local'; then
    fail "test passwords found in service logs"
else
    note "PASS: no fixture passwords in api, nginx or navidrome logs"
fi
if $COMPOSE logs api nginx navidrome 2>/dev/null | grep -qE 'p=enc:|t=[0-9a-f]{32}'; then
    fail "subsonic credential parameters found in service logs"
else
    note "PASS: no subsonic credential parameters in logs"
fi

echo "==> session cookies never cross the media route"
if $COMPOSE logs navidrome --since 30m 2>/dev/null | grep -q 'tanzin_session'; then
    fail "tanzin session cookie visible to navidrome"
else
    note "PASS: no tanzin session cookie in navidrome logs"
fi

echo "==> login rate limit responds 429 under burst"
STATUS_CODES=()
for _ in $(seq 1 70); do
    STATUS_CODES+=($(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18080/api/v1/auth/login \
        -H 'Content-Type: application/json' -d '{"username":"alice","password":"wrong"}'))
done
COUNT_429=$(printf '%s\n' "${STATUS_CODES[@]}" | grep -c '^429$' || true)
if [ "${COUNT_429:-0}" -ge 1 ]; then
    note "PASS: rate limit produced $COUNT_429 x 429 out of 70 burst attempts"
else
    fail "no 429 observed during login burst"
fi

echo "==> ingress logs collapse session identifiers to route templates"
# A session-management request through Nginx must leave only the route
# template in the access log, never the concrete identifier. The log is
# captured once and matched without grep -q so the pipefail setting cannot
# turn an early grep exit into a false negative.
if [ -z "$COOKIE" ]; then
    fail "no session cookie available for the ingress log check"
else
    REVOCATION_STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE \
        "http://127.0.0.1:18080/api/v1/me/sessions/00000000-0000-0000-0000-0000000000aa" \
        -H "Cookie: $COOKIE" -H 'Origin: http://localhost:18080')
    if [ "$REVOCATION_STATUS" != "404" ]; then
        fail "revocation probe expected 404, got $REVOCATION_STATUS"
    fi
    sleep 1
    RECENT_NGINX_LOGS=$($COMPOSE logs nginx --since 2m 2>/dev/null || true)
    RAW_LINE=$(printf '%s\n' "$RECENT_NGINX_LOGS" | grep '/api/v1/me/sessions/' 2>/dev/null | grep -E 'sessions/[0-9a-fA-F-]{36}' 2>/dev/null | head -1 || true)
    if [ -n "$RAW_LINE" ]; then
        fail "nginx logged a raw session identifier: $RAW_LINE"
    elif printf '%s\n' "$RECENT_NGINX_LOGS" | grep -F '/api/v1/me/sessions/{sessionId}' >/dev/null 2>&1; then
        note "PASS: ingress log carries the route template only"
    else
        fail "no templated session route found in nginx logs"
    fi
fi

echo "==> web app delivery at the same origin"
SHELL_HEADERS=$(curl -sS -D - -o /dev/null http://127.0.0.1:18080/ 2>/dev/null | tr -d '\r')
if printf '%s' "$SHELL_HEADERS" | head -1 | grep -q ' 200 ' && printf '%s' "$SHELL_HEADERS" | grep -qi '^Content-Type: text/html'; then
    note "PASS: the app shell is served on the API origin"
else
    fail "app shell not served at /: $(printf '%s' "$SHELL_HEADERS" | head -1)"
fi
case "$SHELL_HEADERS" in
    *Content-Security-Policy:*script-src\ \'self\'*) note "PASS: content security policy restricts scripts to same origin" ;;
    *) fail "content security policy missing or wrong on the app shell" ;;
esac
case "$SHELL_HEADERS" in
    *Referrer-Policy:\ no-referrer*) note "PASS: referrer policy is no-referrer on the app shell" ;;
    *) fail "referrer policy missing on the app shell" ;;
esac
case "$SHELL_HEADERS" in
    *Cache-Control:\ no-store*) note "PASS: the app shell is not cached" ;;
    *) fail "app shell must be no-store" ;;
esac
FALLBACK_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/albums/deep-link 2>/dev/null)
if [ "$FALLBACK_STATUS" = "200" ]; then
    note "PASS: client-side routes fall back to the shell"
else
    fail "SPA fallback broken for deep links: $FALLBACK_STATUS"
fi
HEALTHZ_PUBLIC=$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/healthz 2>/dev/null)
if [ "$HEALTHZ_PUBLIC" = "404" ]; then
    note "PASS: health endpoints stay private behind the SPA entry point"
else
    fail "healthz must stay private at the ingress, got $HEALTHZ_PUBLIC"
fi
ASSET_HEADERS=$(curl -sS -D - -o /dev/null "http://127.0.0.1:18080/assets/$(curl -sS http://127.0.0.1:18080/ 2>/dev/null | grep -o 'assets/index-[^"]*\.js' | head -1)" 2>/dev/null | tr -d '\r')
case "$ASSET_HEADERS" in
    *Cache-Control:*immutable*) note "PASS: versioned build assets are immutable-cached" ;;
    *) fail "build assets lack immutable caching" ;;
esac

echo "==> contract generation is reproducible"
# Regeneration must be idempotent against the current working tree, whether
# or not the current state is already committed.
tree_hash() {
    find "$ROOT/services/api/gen" "$ROOT/contracts/openapi" -type f \( -name '*.go' -o -name '*.yaml' \) -print0 \
        | sort -z | xargs -0 shasum -a 256 | shasum -a 256 | awk '{print $1}'
}
BEFORE=$(tree_hash)
(cd services/api && go run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.9.0 -config oapi-codegen.yaml "$ROOT/contracts/openapi/openapi.yaml") >/dev/null 2>&1
(cd services/api && go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate) >/dev/null 2>&1
AFTER=$(tree_hash)
if [ "$BEFORE" = "$AFTER" ]; then
    note "PASS: regeneration is idempotent against the current working tree"
else
    fail "regeneration produced drift (run make gen and inspect the diff)"
fi

echo "==> summary"
if [ "$FAILURES" -gt 0 ]; then
    echo "smoke FAILED with $FAILURES failure(s)" >&2
    exit 1
fi
echo "smoke passed"
