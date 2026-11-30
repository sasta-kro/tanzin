-- Listening history of one account. Every statement is scoped to the owning
-- user; there is no path to read or write another account's history.

-- name: InsertPlayEvent :one
INSERT INTO play_events (
    user_id, occurrence_id, track_id, track_title, track_artist,
    track_album, track_duration_ms, listened_ms
) VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8
)
ON CONFLICT (user_id, occurrence_id) DO NOTHING
RETURNING id, user_id, occurrence_id, track_id, track_title, track_artist,
          track_album, track_duration_ms, listened_ms, occurred_at;

-- name: GetPlayEvent :one
SELECT id, user_id, occurrence_id, track_id, track_title, track_artist,
       track_album, track_duration_ms, listened_ms, occurred_at
FROM play_events
WHERE user_id = $1 AND occurrence_id = $2;

-- name: ListPlayEvents :many
SELECT id, user_id, occurrence_id, track_id, track_title, track_artist,
       track_album, track_duration_ms, listened_ms, occurred_at
FROM play_events
WHERE user_id = $1
ORDER BY occurred_at DESC, id DESC
LIMIT $2 OFFSET $3;
