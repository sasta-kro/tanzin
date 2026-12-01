# Recovery archive and checksum contract shared by the backup writer
# (prod-backup.sh), the restore verifier (prod-restore.sh) and the deploy
# gate (prod-deploy.sh).
BACKUP_SECRET_FILES=(postgres_password tanzin_database_url navidrome.env grafana_admin_password tunnel_token)

# Every artifact of one published backup directory, in the order the writer
# records it in SHA256SUMS. The verifier compares sorted names, so this
# order matters only to the emitted manifest.
BACKUP_ARTIFACTS=(postgres.dump navidrome.db counts.json secrets.tar.gz environment.env)

# Engine digest queries: the ordered concatenations whose host-side digests
# the backup manifest records and the restore compares. Both sides must run
# the exact same query, or a healthy restore would report drift.
BACKUP_PLAYLISTS_DIGEST_SQL="select coalesce(group_concat(id, ','), '') from (select id from playlist order by id)"
BACKUP_STARRED_DIGEST_SQL="select coalesce(group_concat(user_id || ':' || item_id, ','), '') from (select user_id, item_id from annotation where starred = 1 order by user_id, item_id)"

# host_md5 digests text with whichever md5 tool the host ships: the sqlite3
# build inside the engine image has no md5 SQL function, so digest strings
# are hashed host-side in both the writer and the restore verifier.
host_md5() {
    if command -v md5 >/dev/null 2>&1; then
        printf '%s' "$1" | md5 -q
    else
        printf '%s' "$1" | md5sum | cut -d' ' -f1
    fi
}

verify_backup_integrity() {
    local directory="$1" artifact names expected
    for artifact in "${BACKUP_ARTIFACTS[@]}" SHA256SUMS; do
        [ -f "$directory/$artifact" ] && [ ! -L "$directory/$artifact" ] || return 1
    done

    # A successful checksum command alone does not prove every file was checked.
    names=$(awk '
        NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/ || substr($0,65,2) != "  " { exit 1 }
        { print $2 }
    ' "$directory/SHA256SUMS") || return 1
    names=$(printf '%s\n' "$names" | LC_ALL=C sort) || return 1
    expected=$(printf '%s\n' "${BACKUP_ARTIFACTS[@]}" | LC_ALL=C sort)
    [ "$names" = "$expected" ] || return 1

    if command -v sha256sum >/dev/null 2>&1; then
        (cd "$directory" && sha256sum -c SHA256SUMS --quiet)
    else
        (cd "$directory" && shasum -a 256 -c SHA256SUMS --quiet)
    fi
}
