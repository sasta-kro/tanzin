-- Playlist organization metadata. Every statement is scoped to one account,
-- and the walk helpers take row locks so concurrent parent moves serialize
-- inside one transaction instead of interleaving into a cycle.

-- name: GetPlaylistMeta :one
SELECT user_id, playlist_id, parent_playlist_id, updated_at
FROM playlist_metadata
WHERE user_id = $1 AND playlist_id = $2;

-- name: CountPlaylistMeta :one
-- Upper bound for the parent-chain walk of one account.
SELECT count(*) FROM playlist_metadata WHERE user_id = $1;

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

-- name: ListPlaylistParents :many
SELECT playlist_id, parent_playlist_id
FROM playlist_metadata
WHERE user_id = $1;

-- name: ListPlaylistTags :many
SELECT playlist_id, tag, tag_folded
FROM playlist_tags
WHERE user_id = $1
ORDER BY playlist_id, created_at, tag_folded;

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
