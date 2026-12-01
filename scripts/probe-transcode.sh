#!/usr/bin/env bash
# Actual-output verification for increment 05: exercises the public Tanzin
# media path through Nginx in both quality modes and inspects the delivered
# bytes with ffprobe on the host. Complements the integration suite with real
# codec and bitrate measurements of the conversion profile.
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

note() { echo "    $*"; }

echo "==> login through the public entry point"
COOKIE_JAR="$OUT/cookies.txt"
rm -f "$COOKIE_JAR"
LOGIN_STATUS=$(curl -sS -o "$OUT/login.json" -w '%{http_code}' -c "$COOKIE_JAR" \
    -H 'Content-Type: application/json' -H "Origin: http://localhost:18080" \
    -d "{\"username\":\"$USER\",\"password\":\"$PASS\"}" \
    "$BASE/api/v1/auth/login")
note "login status: $LOGIN_STATUS"

echo "==> resolving the FLAC fixture track through the Tanzin search endpoint"
TRACK_ID=$(curl -sS -b "$COOKIE_JAR" "$BASE/api/v1/search?q=Wool%20and%20Neon&limit=5" \
    | python3 -c '
import json, sys
data = json.load(sys.stdin)
for track in data.get("tracks", []):
    if track.get("title") == "Wool and Neon":
        print(track["id"])
        break
')
note "track id: $TRACK_ID"

probe_quality() { # name query expected-type
    local name="$1" query="$2" expected_type="$3"
    echo "==> $name through Nginx"
    local headers="$OUT/$name-headers.txt" body="$OUT/$name.bin"
    curl -sS -b "$COOKIE_JAR" -D "$headers" -o "$body" -w 'code=%{http_code} ttfb=%{time_starttransfer} total=%{time_total} size=%{size_download}\n' \
        "$BASE/api/v1/media/tracks/$TRACK_ID?$query" | sed 's/^/        /'
    local content_type accept_ranges
    content_type=$(grep -i '^content-type:' "$headers" | tr -d '\r' | awk '{print $2}')
    accept_ranges=$(grep -i '^accept-ranges:' "$headers" | tr -d '\r' | awk '{print $2}')
    note "content-type: $content_type (expected $expected_type)"
    note "accept-ranges: $accept_ranges"
    if command -v ffprobe >/dev/null 2>&1 && [ -s "$body" ]; then
        ffprobe -v error -show_entries format=format_name,duration,bit_rate -show_entries stream=codec_name,codec_type -of default=nw=1 "$body" | sed 's/^/        /'
    fi
    # Cached range behavior on the same conversion key.
    echo "    range probe on the same key:"
    curl -sS -b "$COOKIE_JAR" -D "$OUT/$name-range-headers.txt" -o /dev/null \
        -H 'Range: bytes=0-999' -w '        range_code=%{http_code}\n' \
        "$BASE/api/v1/media/tracks/$TRACK_ID?$query"
    grep -iE '^(content-range|accept-ranges):' "$OUT/$name-range-headers.txt" | tr -d '\r' | sed 's/^/        /'
}

probe_quality "standard" "quality=standard" "audio/mpeg"
probe_quality "datasaver" "quality=datasaver" "audio/mpeg"
probe_quality "original" "quality=original" "audio/flac"

echo "==> original checksum against the fixture"
if [ -s "$OUT/original.bin" ] && [ -f "$FIXTURE" ]; then
    shasum -a 256 "$OUT/original.bin" "$FIXTURE" | sed 's/^/        /'
fi

echo "==> conversion capacity probe (two held conversions, third rejected)"
# Host-side clients cannot hold a slot: Docker Desktop's forwarded port
# buffers whole responses. The holders run inside the Compose network where
# real TCP backpressure applies, mirroring the integration suite.
NETWORK=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$(docker compose ps -q api)" | awk '{print $1}')
COOKIE_VALUE=$(grep tanzin_session "$COOKIE_JAR" | awk '{print $NF}')
for target in "quality=standard" "quality=original&accept=mp3"; do
    docker run --rm --network "$NETWORK" curlimages/curl:8.17.0 \
        --limit-rate 20k --max-time 4 -sS -o /dev/null \
        -H "Cookie: tanzin_session=$COOKIE_VALUE" \
        "http://api:8080/api/v1/media/tracks/$TRACK_ID?$target" &
done
sleep 2
BUSY_CODE=$(curl -sS -D "$OUT/busy-headers.txt" -o "$OUT/busy-body.json" -w '%{http_code}' -b "$COOKIE_JAR" \
    "$BASE/api/v1/media/tracks/$TRACK_ID?quality=datasaver")
note "busy status: $BUSY_CODE"
grep -iE '^(retry-after|content-type):' "$OUT/busy-headers.txt" | tr -d '\r' | sed 's/^/        /'
python3 -c '
import json
data = json.load(open("'"$OUT"'/busy-body.json"))
print("        busy detail:", data.get("detail", ""))' 2>/dev/null || cat "$OUT/busy-body.json"
wait

echo "==> probe artifacts under $OUT"
ls -la "$OUT" | sed 's/^/        /'
