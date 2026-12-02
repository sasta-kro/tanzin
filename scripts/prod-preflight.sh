#!/usr/bin/env bash
# Pre-start mount and configuration checks for the Tanzin production stack.
# Every failure is actionable: the script names the exact fix. Run it before
# the first start, after any storage change, and before every upgrade.
#
#   scripts/prod-preflight.sh --data-root DIR --secrets-dir DIR [--music-dir DIR]
#                              [--allow-empty-music]
#
# Exits nonzero when any required piece is missing. On a non-Fedora host the
# SELinux check reports as SKIPPED (it cannot be simulated elsewhere) and
# ownership checks only run for root, mirroring how prod-bootstrap.sh
# provisions a real guest.
set -euo pipefail

DATA_ROOT=""
SECRETS_DIR=""
MUSIC_DIR=""
ALLOW_EMPTY_MUSIC=0

while [ $# -gt 0 ]; do
    case "$1" in
        --data-root) DATA_ROOT="${2:?}"; shift 2 ;;
        --secrets-dir) SECRETS_DIR="${2:?}"; shift 2 ;;
        --music-dir) MUSIC_DIR="${2:?}"; shift 2 ;;
        --allow-empty-music) ALLOW_EMPTY_MUSIC=1; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "$DATA_ROOT" ] || [ -z "$SECRETS_DIR" ]; then
    echo "usage: $0 --data-root DIR --secrets-dir DIR [--music-dir DIR] [--allow-empty-music]" >&2
    exit 2
fi

FAILURES=0

fail() {
    echo "FAIL: $1" >&2
    echo "      $2" >&2
    FAILURES=$((FAILURES + 1))
}

ok() {
    echo "ok:   $1"
}

skip() {
    echo "SKIP: $1"
}

# GNU stat interprets -f as a filesystem report and can print to stdout
# before returning an error. Select the syntax before inspecting any paths.
STAT_FORMAT_OPTION=-c
STAT_MODE_FORMAT='%a'
if ! stat -c '%a' / >/dev/null 2>&1; then
    STAT_FORMAT_OPTION=-f
    STAT_MODE_FORMAT='%Lp'
fi

file_mode() {
    stat "$STAT_FORMAT_OPTION" "$STAT_MODE_FORMAT" "$1"
}

file_owner() {
    stat "$STAT_FORMAT_OPTION" '%u' "$1"
}

required_dir() {
    local path="$1" purpose="$2" fix="$3" owner_uid="${4:-}"
    if [ ! -d "$path" ]; then
        fail "$path is missing ($purpose)" "$fix"
        return
    fi
    if [ ! -w "$path" ] && [ "$(id -u)" -ne 0 ]; then
        fail "$path is not writable" "run as root or fix ownership: $fix"
        return
    fi
    if [ -n "$owner_uid" ]; then
        if [ "$(id -u)" -eq 0 ]; then
            local owner
            owner=$(file_owner "$path")
            if [ "$owner" != "$owner_uid" ]; then
                fail "$path is owned by uid $owner, service runs as $owner_uid" "chown -R $owner_uid:$owner_uid $path"
                return
            fi
        else
            skip "$path ownership check (not root; verify on the guest)"
        fi
    fi
    ok "$path ($purpose)"
}

# required_secret checks presence, content, permission BITS and ownership.
# Compose file-source secrets are bind mounts, so the mode and uid the
# container sees are the file's real ones: group or world permissions on a
# secret are an exposure no matter the numeric mode, hence the bitwise test
# instead of a numeric comparison (0440 or 0004 would both pass a ">600"
# check while exposing the secret).
required_secret() {
    local path="$1" purpose="$2" owner_uid="$3"
    if [ ! -f "$path" ]; then
        fail "secret file $path is missing ($purpose)" "run scripts/prod-bootstrap.sh --data-root $DATA_ROOT --secrets-dir $SECRETS_DIR"
        return
    fi
    if [ ! -s "$path" ]; then
        fail "secret file $path is empty" "re-run prod-bootstrap.sh or fill it with the real value"
        return
    fi
    local mode
    mode=$(file_mode "$path")
    if [ $((8#$mode & 8#077)) -ne 0 ]; then
        fail "secret file $path has mode $mode (group/world bits set)" "chmod 400 $path"
        return
    fi
    if [ $((8#$mode & 8#400)) -eq 0 ]; then
        fail "secret file $path has mode $mode (owner cannot read)" "chmod 400 $path"
        return
    fi
    if [ "$(id -u)" -eq 0 ]; then
        local owner
        owner=$(file_owner "$path")
        if [ "$owner" != "$owner_uid" ]; then
            fail "secret file $path is owned by uid $owner, its reader runs as $owner_uid" "chown $owner_uid:$owner_uid $path (rerun prod-bootstrap.sh)"
            return
        fi
        ok "$path ($purpose, mode $mode, owner $owner_uid)"
    else
        ok "$path ($purpose, mode $mode; ownership verified on the guest as root)"
    fi
}

echo "==> checking persistent layout under $DATA_ROOT"
required_dir "$DATA_ROOT/postgres" "Tanzin PostgreSQL data" "mkdir -p $DATA_ROOT/postgres (the image chowns it to uid 70 at first start)"
required_dir "$DATA_ROOT/navidrome-data" "music engine state" "mkdir -p $DATA_ROOT/navidrome-data && chown -R 65534:65534 $DATA_ROOT/navidrome-data" 65534
required_dir "$DATA_ROOT/observability/prometheus" "metrics storage" "mkdir -p $DATA_ROOT/observability/prometheus && chown -R 65534:65534 $DATA_ROOT/observability/prometheus" 65534
required_dir "$DATA_ROOT/observability/grafana" "dashboard storage" "mkdir -p $DATA_ROOT/observability/grafana && chown -R 472:472 $DATA_ROOT/observability/grafana" 472
required_dir "$DATA_ROOT/backups" "rotating database backups" "mkdir -p $DATA_ROOT/backups"

if [ -n "$MUSIC_DIR" ]; then
    echo "==> checking the music mount"
    if [ ! -d "$MUSIC_DIR" ]; then
        fail "$MUSIC_DIR is missing (source media)" "mount the library disk, then rerun this check"
    else
        MUSIC_COUNT=$(find "$MUSIC_DIR" -type f \( -iname '*.mp3' -o -iname '*.flac' -o -iname '*.ogg' -o -iname '*.wav' \) 2>/dev/null | head -50 | wc -l | tr -d ' ')
        if [ "$MUSIC_COUNT" -eq 0 ]; then
            if [ "$ALLOW_EMPTY_MUSIC" -eq 1 ]; then
                echo "warn: $MUSIC_DIR has no audio files; starting anyway (--allow-empty-music). The engine will index an empty library."
            else
                fail "$MUSIC_DIR contains no audio files" "the disk is probably not mounted; mount it, or pass --allow-empty-music for a deliberate empty start"
            fi
        else
            ok "$MUSIC_DIR (at least $MUSIC_COUNT audio files)"
        fi
    fi
fi

echo "==> checking secrets under $SECRETS_DIR"
# The directory itself may be traversed by the nonroot services but never
# written or listed by anyone but root: 751, no group/world write bits.
if [ -d "$SECRETS_DIR" ]; then
    SECRETS_MODE=$(file_mode "$SECRETS_DIR")
    if [ $((8#$SECRETS_MODE & 8#022)) -ne 0 ]; then
        fail "secrets dir $SECRETS_DIR has mode $SECRETS_MODE (group/world writable)" "chmod 751 $SECRETS_DIR"
    else
        ok "$SECRETS_DIR (mode $SECRETS_MODE)"
    fi
else
    fail "secrets dir $SECRETS_DIR is missing" "run scripts/prod-bootstrap.sh --data-root $DATA_ROOT --secrets-dir $SECRETS_DIR"
fi
required_secret "$SECRETS_DIR/postgres_password" "PostgreSQL role password" 70
required_secret "$SECRETS_DIR/tanzin_database_url" "API database URL" 65532
required_secret "$SECRETS_DIR/navidrome.env" "engine settings incl. encryption key" "$(id -u)"
required_secret "$SECRETS_DIR/grafana_admin_password" "Grafana administrator password" 472
required_secret "$SECRETS_DIR/tunnel_token" "Cloudflare connector token" 65532

if [ -f "$SECRETS_DIR/tanzin_database_url" ] && [ -f "$SECRETS_DIR/postgres_password" ]; then
    # Cross-check the URL against the postgres password without printing either.
    if python3 - "$SECRETS_DIR" 2>/dev/null <<'PYEOF'
from pathlib import Path
from urllib.parse import unquote, urlsplit
import sys

directory = Path(sys.argv[1])
url = urlsplit((directory / "tanzin_database_url").read_text(encoding="utf-8").strip())
password = (directory / "postgres_password").read_bytes().decode("utf-8").partition("\n")[0]
sys.exit(not (
    url.scheme == "postgres" and url.username == "tanzin"
    and url.hostname == "postgres" and url.port == 5432 and url.path == "/tanzin"
    and url.password is not None and unquote(url.password, errors="strict") == password
))
PYEOF
    then
        ok "database URL matches the PostgreSQL password"
    else
        fail "tanzin_database_url does not embed the postgres_password value" "remove tanzin_database_url and rerun prod-bootstrap.sh, which rebuilds it from the password in force"
    fi
fi

echo "==> checking SELinux contexts"
if command -v lsattr >/dev/null 2>&1 && command -v matchpathcon >/dev/null 2>&1; then
    check_context() {
        local path="$1" expected="$2"
        local context
        context=$(stat -c '%C' "$path" 2>/dev/null || true)
        if [ -z "$context" ]; then
            echo "warn: no context reported for $path"
        elif [[ "$context" == *"$expected"* ]]; then
            ok "$path ($context)"
        else
            fail "$path has context '$context'" "restore the persistent label: semanage fcontext -a -t $expected '$path(/.*)?' && restorecon -R '$path'"
        fi
    }
    check_context "$DATA_ROOT/postgres" "container_file_t"
    check_context "$DATA_ROOT/navidrome-data" "container_file_t"
    # File-source Compose secrets are bind mounts without automatic
    # relabeling: on Fedora they must sit inside the prelabeled persistent
    # layout, which the /srv/tanzin fcontext rule covers.
    check_context "$SECRETS_DIR" "container_file_t"
    if [ -n "$MUSIC_DIR" ] && [ -d "$MUSIC_DIR" ]; then
        # The music mount must be prelabeled: compose deliberately does not
        # relabel it, so an unlabeled mount would fail at start.
        check_context "$MUSIC_DIR" "container_file_t"
    fi
else
    echo "SKIP: SELinux tooling unavailable (expected outside Fedora)."
    echo "      On the guest verify with: stat -c '%C' $DATA_ROOT $SECRETS_DIR $MUSIC_DIR"
fi

echo
if [ "$FAILURES" -gt 0 ]; then
    echo "preflight FAILED with $FAILURES problem(s). Fix them before starting the stack." >&2
    exit 1
fi
echo "preflight passed."
