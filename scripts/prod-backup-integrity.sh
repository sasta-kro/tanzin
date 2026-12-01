# Recovery archive and checksum contract.
BACKUP_SECRET_FILES=(postgres_password tanzin_database_url navidrome.env grafana_admin_password tunnel_token)

verify_backup_integrity() {
    local directory="$1" artifact names expected
    local -a artifacts=(counts.json environment.env navidrome.db postgres.dump secrets.tar.gz)
    for artifact in "${artifacts[@]}" SHA256SUMS; do
        [ -f "$directory/$artifact" ] && [ ! -L "$directory/$artifact" ] || return 1
    done

    # A successful checksum command alone does not prove every file was checked.
    names=$(awk '
        NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/ || substr($0,65,2) != "  " { exit 1 }
        { print $2 }
    ' "$directory/SHA256SUMS") || return 1
    names=$(printf '%s\n' "$names" | LC_ALL=C sort) || return 1
    expected=$(printf '%s\n' "${artifacts[@]}")
    [ "$names" = "$expected" ] || return 1

    if command -v sha256sum >/dev/null 2>&1; then
        (cd "$directory" && sha256sum -c SHA256SUMS --quiet)
    else
        (cd "$directory" && shasum -a 256 -c SHA256SUMS --quiet)
    fi
}
