#!/usr/bin/env bash
# Private single-transcode sanity probe for increment 05.
#
# Runs one cold transcode of the FLAC fixture directly against the private
# Navidrome instance from inside the Compose network, characterizes its
# output and seek behavior, and records the results for later increments.
# Nothing here is part of the public API contract.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SCRATCH=/private/tmp/tanzin-inc01-9000ad6
mkdir -p "$SCRATCH"
OUT="$SCRATCH/transcode-probe"
mkdir -p "$OUT"

COMPOSE="docker compose"
# Resolve the compose-qualified core network from the running navidrome
# container; it is the only service attached there besides the API.
CORE_NET="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$($COMPOSE ps -q navidrome)")"

ALICE_PASS='tanzin-alice-local'
CURL_IMAGE="curlimages/curl:8.17.0"

nd_probe() { # runs a curl command inside the compose core network
    docker run --rm --network "$CORE_NET" -v "$OUT:/out" "$CURL_IMAGE" "$@"
}

echo "==> resolving fixture track id from Navidrome search3"
SALT=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
TOKEN=$(python3 -c "
import hashlib, sys
print(hashlib.md5(('$ALICE_PASS' + '$SALT').encode()).hexdigest())
")
SEARCH=$(nd_probe -fsS "http://navidrome:4533/rest/search3?query=Wool+and+Neon&songCount=1&songOffset=0&artistCount=0&albumCount=0&u=alice&t=$TOKEN&s=$SALT&v=1.16.1&c=tanzin-probe&f=json")
TRACK_ID=$(echo "$SEARCH" | python3 -c 'import json,sys; print(json.load(sys.stdin)["subsonic-response"]["searchResult3"]["song"][0]["id"])')
note() { echo "    $*"; }
note "track id: $TRACK_ID"

echo "==> cold transcode probe (format=mp3 maxBitRate=128)"
SALT=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
TOKEN=$(python3 -c "
import hashlib
print(hashlib.md5(('$ALICE_PASS' + '$SALT').encode()).hexdigest())
")
nd_probe -sS -D /out/headers-cold.txt -o /out/cold.mp3 \
    -w 'ttfb_seconds=%{time_starttransfer}\ntotal_seconds=%{time_total}\nsize_bytes=%{size_download}\nhttp_code=%{http_code}\n' \
    "http://navidrome:4533/rest/stream?id=$TRACK_ID&format=mp3&maxBitRate=128&u=alice&t=$TOKEN&s=$SALT&v=1.16.1&c=tanzin-probe&f=json" \
    > "$OUT/cold-stats.txt" || true
note "cold stats:"; sed 's/^/        /' "$OUT/cold-stats.txt"
note "cold headers:"; sed 's/^/        /' "$OUT/headers-cold.txt" | head -15

echo "==> warm transcode probe (cache reuse)"
SALT=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
TOKEN=$(python3 -c "
import hashlib
print(hashlib.md5(('$ALICE_PASS' + '$SALT').encode()).hexdigest())
")
nd_probe -sS -D /out/headers-warm.txt -o /dev/null \
    -w 'ttfb_seconds=%{time_starttransfer}\ntotal_seconds=%{time_total}\nsize_bytes=%{size_download}\nhttp_code=%{http_code}\n' \
    "http://navidrome:4533/rest/stream?id=$TRACK_ID&format=mp3&maxBitRate=128&u=alice&t=$TOKEN&s=$SALT&v=1.16.1&c=tanzin-probe&f=json" \
    > "$OUT/warm-stats.txt" || true
note "warm stats:"; sed 's/^/        /' "$OUT/warm-stats.txt"

echo "==> range behavior on the transcode path"
SALT=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
TOKEN=$(python3 -c "
import hashlib
print(hashlib.md5(('$ALICE_PASS' + '$SALT').encode()).hexdigest())
")
nd_probe -sS -o /dev/null -D /out/headers-range.txt \
    -H 'Range: bytes=0-999' \
    -w 'http_code=%{http_code}\n' \
    "http://navidrome:4533/rest/stream?id=$TRACK_ID&format=mp3&maxBitRate=128&u=alice&t=$TOKEN&s=$SALT&v=1.16.1&c=tanzin-probe&f=json" \
    > "$OUT/range-stats.txt" || true
note "range stats:"; sed 's/^/        /' "$OUT/range-stats.txt"
note "range headers:"; sed 's/^/        /' "$OUT/headers-range.txt" | head -12

echo "==> client cancellation mid-transcode (fresh cache key via 64kbps)"
SALT=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
TOKEN=$(python3 -c "
import hashlib
print(hashlib.md5(('$ALICE_PASS' + '$SALT').encode()).hexdigest())
")
nd_probe -sS --max-time 2 -o /dev/null \
    "http://navidrome:4533/rest/stream?id=$TRACK_ID&format=mp3&maxBitRate=64&u=alice&t=$TOKEN&s=$SALT&v=1.16.1&c=tanzin-probe&f=json" \
    > /dev/null 2>&1 || note "curl exited with cancel status as expected"
sleep 3

echo "==> navidrome log evidence around the probe"
$COMPOSE logs navidrome --since 10m > "$OUT/navidrome-logs.txt" 2>&1
grep -iE 'transcod|cancell|client disconnect|Streaming' "$OUT/navidrome-logs.txt" | tail -12 | sed 's/^/        /' || note "(no matching navidrome log lines)"

echo "==> transcoded output analysis (host ffprobe)"
if command -v ffprobe >/dev/null 2>&1 && [ -s "$OUT/cold.mp3" ]; then
    ffprobe -v error -show_entries format=format_name,duration,bit_rate -of default=nw=1 "$OUT/cold.mp3" | sed 's/^/        /'
else
    note "cold.mp3 missing or ffprobe unavailable"
fi

echo "==> probe artifacts saved under $OUT"
ls -la "$OUT" | sed 's/^/        /'
