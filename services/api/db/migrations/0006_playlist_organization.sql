-- +goose Up
-- Increment 11: per-account playlist organization metadata.
--
-- The music engine keeps owning playlist names, entries and revisions. This
-- schema holds only each Tanzin account's organization choices, keyed by the
-- engine playlist identifier so engine-side renames, edits and duplicate
-- names never disturb the binding. A playlist without a row sits at the
-- Library root with zero tags, which also migrates every existing playlist.
--
-- The composite foreign keys keep parents and tags inside one account's
-- metadata. Parent rows are never removed by the database on delete; the
-- application detaches children first, and a parent that vanished in the
-- engine leaves children rendering at the root instead of dangling.
CREATE TABLE playlist_metadata (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    playlist_id TEXT NOT NULL,
    parent_playlist_id TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, playlist_id),
    FOREIGN KEY (user_id, parent_playlist_id)
        REFERENCES playlist_metadata (user_id, playlist_id)
);

CREATE INDEX playlist_metadata_parent_idx
    ON playlist_metadata (user_id, parent_playlist_id)
    WHERE parent_playlist_id IS NOT NULL;

-- Tags store the display spelling next to the case-folded matching key, so
-- selection matches case-insensitively while the listener's spelling stays
-- visible. Uniqueness is per folded spelling.
CREATE TABLE playlist_tags (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    playlist_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    tag_folded TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, playlist_id, tag_folded),
    FOREIGN KEY (user_id, playlist_id)
        REFERENCES playlist_metadata (user_id, playlist_id)
        ON DELETE CASCADE
);

-- +goose Down
DROP TABLE playlist_tags;
DROP TABLE playlist_metadata;
