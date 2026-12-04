#!/usr/bin/env bash
# Manual app rollout for the Fedora Compose host after a push to main.
set -Eeuo pipefail
umask 077

case ${1:-} in
    ''|--check) ;;
    *) echo 'Usage: sudo tanzin-update [--check]' >&2; exit 2 ;;
esac

data=/srv/tanzin
state=$data/state
revision_file=$state/manual-release
repo=$state/manual-source.git
compose_file=$data/releases/513a176/compose.prod.yml
compose=(docker compose -p tanzin --env-file "$data/tanzin.env"
    -f "$compose_file" -f "$data/host.compose.yml")
source_git=(git --git-dir="$repo")

fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || fail 'Run with sudo to access the protected Tanzin configuration.'
[ -s "$revision_file" ] || fail 'The deployed revision marker is missing.'
mkdir "$state/.deploy-lock" 2>/dev/null || fail 'Another deployment holds the Tanzin lock.'

work_dir=
rollback=0
services=()
previous_images=()
cleanup() {
    local result=$? index
    trap - EXIT
    set +e
    if [ "$rollback" -eq 1 ]; then
        echo 'Update failed. Restoring the previous app images.' >&2
        for index in "${!services[@]}"; do
            docker tag "${previous_images[index]}" "tanzin-${services[index]}:latest"
        done
        "${compose[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 120 "${services[@]}" ||
            echo 'Rollback failed. Inspect the Tanzin app containers.' >&2
    fi
    if [ -n "$work_dir" ]; then rm -rf -- "$work_dir"; fi
    rmdir "$state/.deploy-lock"
    exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

active=$(<"$revision_file")
[[ $active =~ ^[0-9a-f]{40}$ ]] || fail 'The deployed revision marker is invalid.'
if [ ! -f "$repo/HEAD" ]; then git init --bare --quiet "$repo"; fi
"${source_git[@]}" fetch --quiet --no-tags https://github.com/sasta-kro/tanzin.git \
    '+refs/heads/main:refs/remotes/origin/main'
target=$("${source_git[@]}" rev-parse refs/remotes/origin/main)
if [ "$active" = "$target" ]; then
    echo "Tanzin is already at ${target:0:12}."
    exit 0
fi
"${source_git[@]}" merge-base --is-ancestor "$active" "$target" 2>/dev/null ||
    fail "GitHub main (${target:0:12}) does not contain live revision ${active:0:12}. Push a main branch that includes the live revision first."

changed() { ! "${source_git[@]}" diff --quiet "$active" "$target" -- "$@"; }
if changed compose.prod.yml infra/observability services/api/db/migrations; then
    fail 'The release changes production infrastructure or database migrations. Use a planned production deployment with the appropriate backup.'
fi
if changed services/api; then services+=(api); fi
if changed apps/web infra/nginx/nginx.prod.conf package.json pnpm-lock.yaml pnpm-workspace.yaml .dockerignore; then
    services+=(web)
fi
echo "Update ${active:0:12} -> ${target:0:12}. App services: ${services[*]:-none}."
[ "${1:-}" != --check ] || exit 0

work_dir=$(mktemp -d "$state/.manual-update.XXXXXX")
if [ "${#services[@]}" -gt 0 ]; then
    "${compose[@]}" config --no-env-resolution --quiet
    "${source_git[@]}" archive "$target" | tar -xf - -C "$work_dir"
    for service in "${services[@]}"; do
        running=$("${compose[@]}" ps --status running -q "$service")
        [[ $running =~ ^[0-9a-f]+$ ]] || fail "Expected one running container for $service."
        previous_images+=("$(docker inspect -f '{{.Image}}' "$running")")
        build=(docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$target"
            -t "tanzin-$service:$target")
        if [ "$service" = web ]; then
            "${build[@]}" --target production -f "$work_dir/apps/web/Dockerfile" "$work_dir"
        else
            "${build[@]}" --build-arg "TANZIN_SERVICE_VERSION=${target:0:12}" "$work_dir/services/api"
        fi
    done
    rollback=1
    for index in "${!services[@]}"; do
        service=${services[index]}
        docker tag "${previous_images[index]}" "tanzin-$service:rollback"
        docker tag "tanzin-$service:$target" "tanzin-$service:latest"
    done
    "${compose[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 120 "${services[@]}"
    "${compose[@]}" exec -T api wget -q -O /dev/null http://127.0.0.1:8080/readyz
    curl --silent --show-error --fail --max-time 10 http://127.0.0.1:18081/ -o /dev/null
fi
printf '%s\n' "$target" > "$work_dir/revision"
mv -f "$work_dir/revision" "$revision_file"
rollback=0
echo "Tanzin is now at ${target:0:12}."
