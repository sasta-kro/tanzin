#!/usr/bin/env bash
# Actual-output verification for increment 05: exercises the public Tanzin
# media path through Nginx in both quality modes with real assertions on
# status, content type, codec and bitrate windows, and inspects the delivered
# bytes with ffprobe on the host. Fails concisely on any mismatch and cleans
# up every credential artifact it creates.
#
# Requires the local stack (make up), curl, python3 and ffprobe on the host.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SCRATCH=${TANZIN_PROBE_SCRATCH:-/private/tmp/tanzin-inc05-6b310c3}
OUT="$SCRATCH/probe-public"
mkdir -p "$OUT"

BASE="http://127.0.0.1:18080"
USER="${TANZIN_PROBE_USER:-alice}"
PASS="${TANZIN_PROBE_PASS:-tanzin-alice-local}"
FIXTURE="$ROOT/tests/fixtures/music/albums/Hana Ferro/Wool and Neon/01 Wool and Neon.flac"

# Credential artifacts live only in this run's scratch directory and are
# removed on exit, including the cookie jar.
COOKIE_JAR="$OUT/cookies.txt"
FAILED=0
cleanup() {
    rm -f "$COOKIE_JAR" "$OUT/login.json" "$OUT"/*-headers.txt "$OUT/busy-body.json"
    for job in "${HOLDER_JOBS[@]:-}"; do
        kill "$job" >/dev/null 2>&1 || true
    done
    wait >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; FAILED=1; exit 1; }

# assert_eq <description> <actual> <expected>
assert_eq() {
    if [ "$2" != "$3" ]; then
        fail "$1: expected $3, got $2"
    fi
    echo "    PASS: $1 = $3"
}

# assert_range <description> <actual> <min> <max>
assert_range() {
    if [ "$2" -lt "$3" ] || [ "$2" -gt "$4" ]; then
        fail "$1: expected $3..$4, got $2"
    fi
    echo "    PASS: $1 = $2 ($3..$4)"
}

HOLDER_JOBS=()

echo "==> login through the public entry point"
LOGIN_STATUS=$(curl -sS -o "$OUT/login.json" -w '%{http_code}' -c "$COOKIE_JAR" \
    -H 'Content-Type: application/json' -H "Origin: http://localhost:18080" \
    -d "{\"username\":\"$USER\",\"password\":\"$PASS\"}" \
    "$BASE/api/v1/auth/login")
assert_eq "login status" "$LOGIN_STATUS" "200"
[ -s "$COOKIE_JAR" ] || fail "login issued no session cookie"

echo "==> resolving the FLAC fixture track through the Tanzin search endpoint"
TRACK_ID=$(curl -sS -b "$COOKIE_JAR" "$BASE/api/v1/search?q=Wool%20and%20Neon&limit=5" \
    | python3 -c '
import json, sys
data = json.load(sys.stdin)
for track in data.get("tracks", []):
    if track.get("title") == "Wool and Neon":
        print(track["id"])
        break
else:
    sys.exit(3)
') || fail "track not found in search results"
echo "    track id resolved"

# probe_quality <name> <query> <expected content type> <min bitrate> <max bitrate> <min bytes> <max bytes>
probe_quality() {
    local name="$1" query="$2" expected_type="$3" min_br="$4" max_br="$5" min_bytes="$6" max_bytes="$7"
    echo "==> $name through Nginx"
    local headers="$OUT/$name-headers.txt" body="$OUT/$name.bin"
    local code
    code=$(curl -sS -b "$COOKIE_JAR" -D "$headers" -o "$body" -w '%{http_code}' \
        "$BASE/api/v1/media/tracks/$TRACK_ID?$query")
    assert_eq "$name status" "$code" "200"
    local content_type accept_ranges
    content_type=$(grep -i '^content-type:' "$headers" | tr -d '\r' | awk '{print $2}')
    accept_ranges=$(grep -i '^accept-ranges:' "$headers" | tr -d '\r' | awk '{print $2}')
    assert_eq "$name content type" "$content_type" "$expected_type"
    [ -s "$body" ] || fail "$name produced no body"
    local size
    size=$(wc -c < "$body" | tr -d ' ')
    assert_range "$name size" "$size" "$min_bytes" "$max_bytes"

    if command -v ffprobe >/dev/null 2>&1; then
        local measured
        measured=$(ffprobe -v error -show_entries format=bit_rate -of default=nw=1:nk=1 "$body")
        assert_range "$name measured bitrate (format level)" "$measured" "$min_br" "$max_br"
        local codec
        codec=$(ffprobe -v error -show_entries stream=codec_name -of default=nw=1:nk=1 "$body" | head -1)
        assert_eq "$name codec" "$codec" "mp3"
    else
        fail "ffprobe is required for actual-output verification"
    fi
    echo "        accept-ranges: $accept_ranges"

    # Cached range behavior on the same conversion key.
    local range_headers="$OUT/$name-range-headers.txt"
    local range_code
    range_code=$(curl -sS -b "$COOKIE_JAR" -D "$range_headers" -o /dev/null \
        -H 'Range: bytes=0-999' -w '%{http_code}' \
        "$BASE/api/v1/media/tracks/$TRACK_ID?$query")
    assert_eq "$name cached range status" "$range_code" "206"
    grep -i '^content-range: bytes 0-999/' "$range_headers" >/dev/null \
        || fail "$name cached range Content-Range missing"
    echo "    PASS: $name cached range carries Content-Range"
}

# Standard: approximately 128 kbps MP3 for a 180s source.
probe_quality "standard" "quality=standard" "audio/mpeg" 122000 134000 2400000 3300000
# Data saver: approximately 64 kbps MP3.
probe_quality "datasaver" "quality=datasaver" "audio/mpeg" 58000 70000 1100000 1700000

echo "==> original through Nginx"
ORIGINAL_HEADERS="$OUT/original-headers.txt"
ORIGINAL_BODY="$OUT/original.bin"
code=$(curl -sS -b "$COOKIE_JAR" -D "$ORIGINAL_HEADERS" -o "$ORIGINAL_BODY" -w '%{http_code}' \
    "$BASE/api/v1/media/tracks/$TRACK_ID?quality=original")
assert_eq "original status" "$code" "200"
content_type=$(grep -i '^content-type:' "$ORIGINAL_HEADERS" | tr -d '\r' | awk '{print $2}')
assert_eq "original content type" "$content_type" "audio/flac"
accept_ranges=$(grep -i '^accept-ranges:' "$ORIGINAL_HEADERS" | tr -d '\r' | awk '{print $2}')
assert_eq "original accept-ranges" "$accept_ranges" "bytes"
if command -v ffprobe >/dev/null 2>&1; then
    codec=$(ffprobe -v error -show_entries stream=codec_name -of default=nw=1:nk=1 "$ORIGINAL_BODY" | head -1)
    assert_eq "original codec" "$codec" "flac"
    measured=$(ffprobe -v error -show_entries format=bit_rate -of default=nw=1:nk=1 "$ORIGINAL_BODY")
    assert_range "original measured bitrate" "$measured" 300000 400000
fi
[ -f "$FIXTURE" ] || fail "fixture file missing: $FIXTURE"
ACTUAL_SUM=$(shasum -a 256 "$ORIGINAL_BODY" | awk '{print $1}')
EXPECTED_SUM=$(shasum -a 256 "$FIXTURE" | awk '{print $1}')
assert_eq "original checksum matches the fixture" "$ACTUAL_SUM" "$EXPECTED_SUM"

echo "==> conversion capacity probe (one held conversion, second rejected)"
# Host-side clients cannot hold a slot: Docker Desktop's forwarded port
# buffers whole responses. The holder runs inside the Compose network where
# real TCP backpressure applies.
NETWORK=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' \
    "$(docker compose ps -q api)" | awk '{print $1}')
COOKIE_VALUE=$(grep tanzin_session "$COOKIE_JAR" | awk '{print $NF}')
docker run --rm --network "$NETWORK" curlimages/curl:8.17.0 \
    --limit-rate 20k --max-time 4 -sS -o /dev/null \
    -H "Cookie: tanzin_session=$COOKIE_VALUE" \
    "http://api:8080/api/v1/media/tracks/$TRACK_ID?quality=standard" &
HOLDER_JOBS+=("$!")
sleep 2
BUSY_HEADERS="$OUT/busy-headers.txt"
BUSY_BODY="$OUT/busy-body.json"
BUSY_CODE=$(curl -sS -D "$BUSY_HEADERS" -o "$BUSY_BODY" -w '%{http_code}' -b "$COOKIE_JAR" \
    "$BASE/api/v1/media/tracks/$TRACK_ID?quality=datasaver")
assert_eq "busy status" "$BUSY_CODE" "429"
grep -i '^retry-after:' "$BUSY_HEADERS" >/dev/null || fail "busy outcome carries no Retry-After"
BUSY_DETAIL=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("detail",""))' "$BUSY_BODY" 2>/dev/null || true)
[ -n "$BUSY_DETAIL" ] || fail "busy outcome carries no problem detail"
echo "    PASS: busy detail: $BUSY_DETAIL"
for job in "${HOLDER_JOBS[@]}"; do
    wait "$job" >/dev/null 2>&1 || true
done

echo "==> probe verification complete"
