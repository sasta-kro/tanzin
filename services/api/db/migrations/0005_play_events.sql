-- +goose Up
-- Increment 04: Tanzin-owned listening history.
--
-- Play events are Tanzin state, distinct from the engine's playlist and
-- favorite ownership. One row is one qualifying listening occurrence. The
-- (user_id, occurrence_id) pair is unique, so a retried report cannot create
-- a second event for the same occurrence while distinct later listens of the
-- same track stay separate rows. Track facts are snapshotted at record time
-- so history rendering needs no engine round trips; track_id keeps the
-- opaque catalog reference for replay.
CREATE TABLE play_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    occurrence_id TEXT NOT NULL,
    track_id TEXT NOT NULL,
    track_title TEXT NOT NULL,
    track_artist TEXT NOT NULL,
    track_album TEXT NOT NULL,
    track_duration_ms INTEGER NOT NULL CHECK (track_duration_ms >= 0),
    listened_ms INTEGER NOT NULL CHECK (listened_ms >= 0),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, occurrence_id)
);

CREATE INDEX play_events_user_recent_idx ON play_events (user_id, occurred_at DESC, id DESC);

-- +goose Down
DROP TABLE play_events;
