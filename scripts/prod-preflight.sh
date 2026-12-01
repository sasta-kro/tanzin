#!/usr/bin/env bash
# Pre-start mount and configuration checks for the Tanzin production stack.
# Every failure is actionable: the script names the exact fix. Run it before
# the first start, after any storage change, and before every upgrade.
#
#   scripts/prod-preflight.sh --data-root DIR --secrets-dir DIR [--music-dir DIR]
#                              [--allow-empty-music]
#
# Exits nonzero when any required piece is missing. On a non-Fedora host the
# SELinux check reports as SKIPPED (it cannot be simulated elsewhere).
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

required_dir() {
    local path="$1" purpose="$2" fix="$3"
    if [ ! -d "$path" ]; then
        fail "$path is missing ($purpose)" "$fix"
    elif [ ! -w "$path" ] && [ "$(id -u)" -ne 0 ]; then
        # Root can write regardless of mode bits; others need write access.
        if [ ! -w "$path" ]; then
            fail "$path is not writable" "run as root or fix ownership: $fix"
        else
            ok "$path ($purpose)"
        fi
    else
        ok "$path ($purpose)"
    fi
}

required_secret() {
    local path="$1" purpose="$2"
    if [ ! -f "$path" ]; then
        fail "secret file $path is missing ($purpose)" "run scripts/prod-bootstrap.sh --data-root $DATA_ROOT --secrets-dir $SECRETS_DIR"
    elif [ ! -s "$path" ]; then
        fail "secret file $path is empty" "re-run prod-bootstrap.sh or fill it with the real value"
    else
        local mode
        mode=$(stat -f '%Lp' "$path" 2>/dev/null || stat -c '%a' "$path")
        if [ "$mode" -gt 600 ]; then
            fail "secret file $path has mode $mode" "chmod 600 $path"
        else
            ok "$path ($purpose, mode $mode)"
        fi
    fi
}

echo "==> checking persistent layout under $DATA_ROOT"
required_dir "$DATA_ROOT/postgres" "Tanzin PostgreSQL data" "mkdir -p $DATA_ROOT/postgres && chown 70:70 $DATA_ROOT/postgres (the image chowns it at first start)"
required_dir "$DATA_ROOT/navidrome-data" "music engine state" "mkdir -p $DATA_ROOT/navidrome-data && chown 65534:65534 $DATA_ROOT/navidrome-data"
required_dir "$DATA_ROOT/observability/prometheus" "metrics storage" "mkdir -p $DATA_ROOT/observability/prometheus"
required_dir "$DATA_ROOT/observability/grafana" "dashboard storage" "mkdir -p $DATA_ROOT/observability/grafana"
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
required_secret "$SECRETS_DIR/postgres_password" "PostgreSQL role password"
required_secret "$SECRETS_DIR/tanzin_database_url" "API database URL"
required_secret "$SECRETS_DIR/navidrome.env" "engine settings incl. encryption key"
required_secret "$SECRETS_DIR/grafana_admin_password" "Grafana administrator password"
required_secret "$SECRETS_DIR/tunnel_token" "Cloudflare connector token"

if [ -f "$SECRETS_DIR/tanzin_database_url" ]; then
    # Cross-check the URL against the postgres password without printing either.
    URL_LINE=$(head -n 1 "$SECRETS_DIR/tanzin_database_url" | tr -d '[:space:]')
    PW_LINE=$(head -n 1 "$SECRETS_DIR/postgres_password" | tr -d '[:space:]')
    case "$URL_LINE" in
        "postgres://tanzin:${PW_LINE}@postgres:5432/"*) ok "database URL matches the PostgreSQL password" ;;
        *) fail "tanzin_database_url does not embed the postgres_password value" "regenerate with prod-bootstrap.sh or fix the URL by hand" ;;
    esac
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
    if [ -n "$MUSIC_DIR" ] && [ -d "$MUSIC_DIR" ]; then
        # The music mount must be prelabeled: compose deliberately does not
        # relabel it, so an unlabeled mount would fail at start.
        check_context "$MUSIC_DIR" "container_file_t"
    fi
else
    echo "SKIP: SELinux tooling unavailable (expected outside Fedora)."
    echo "      On the guest verify with: stat -c '%C' $DATA_ROOT $MUSIC_DIR"
fi

echo
if [ "$FAILURES" -gt 0 ]; then
    echo "preflight FAILED with $FAILURES problem(s). Fix them before starting the stack." >&2
    exit 1
fi
echo "preflight passed."
