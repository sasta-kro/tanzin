-- Playlist organization metadata. Every statement is scoped to one account,
-- and the walk helpers take row locks so concurrent parent moves serialize
-- inside one transaction instead of interleaving into a cycle.

-- name: UpsertPlaylistMetaAnchor :exec
-- Ensures a metadata row exists for a playlist that is about to receive a
-- parent assignment or tags. Existing organization state stays untouched.
INSERT INTO playlist_metadata (user_id, playlist_id) VALUES ($1, $2)
ON CONFLICT DO NOTHING;

-- name: LockPlaylistMetaForUpdate :one
-- Exclusive row lock on the playlist whose parent is about to change.
SELECT playlist_id, parent_playlist_id
FROM playlist_metadata
WHERE user_id = $1 AND playlist_id = $2
FOR UPDATE;

-- name: ShareLockPlaylistMeta :one
-- Shared row lock on one link of the parent chain being walked. A concurrent
-- parent move of a walked playlist blocks here until the walk's transaction
-- finishes, so the cycle check never reads a chain another move is rewriting.
SELECT playlist_id, parent_playlist_id
FROM playlist_metadata
WHERE user_id = $1 AND playlist_id = $2
FOR SHARE;

-- name: SetPlaylistParent :exec
UPDATE playlist_metadata
SET parent_playlist_id = $3, updated_at = now()
WHERE user_id = $1 AND playlist_id = $2;

-- name: ListPlaylistOrganization :many
-- Parents and tags of one account from a single statement, so a concurrent
-- organization edit can never interleave between the two reads. A playlist
-- without tags still carries its metadata row with null tag columns.
SELECT m.playlist_id, m.parent_playlist_id, t.tag, t.tag_folded
FROM playlist_metadata m
LEFT JOIN playlist_tags t
  ON t.user_id = m.user_id AND t.playlist_id = m.playlist_id
WHERE m.user_id = $1
ORDER BY m.playlist_id, t.created_at, t.tag_folded;

-- name: DeletePlaylistTags :exec
DELETE FROM playlist_tags WHERE user_id = $1 AND playlist_id = $2;

-- name: InsertPlaylistTag :exec
INSERT INTO playlist_tags (user_id, playlist_id, tag, tag_folded)
VALUES ($1, $2, $3, $4)
ON CONFLICT DO NOTHING;

-- name: DetachPlaylistChildren :execrows
-- Drops the deleted playlist from its direct children before the metadata
-- row goes away, which lands those children back at the Library root.
UPDATE playlist_metadata
SET parent_playlist_id = NULL, updated_at = now()
WHERE user_id = $1 AND parent_playlist_id = $2;

-- name: DeletePlaylistMeta :execrows
DELETE FROM playlist_metadata WHERE user_id = $1 AND playlist_id = $2;
