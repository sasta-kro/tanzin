-- +goose Up
-- The music engine matches usernames with SQLite COLLATE NOCASE, which folds
-- ASCII case. Without a folded uniqueness boundary, Tanzin could bind
-- "Alice" and "alice" as two accounts that the engine treats as one identity.
-- LOWER() folds strictly more than the engine does, so this index can only
-- refuse bindings the engine would keep distinct, never merge two distinct
-- engine identities. Stored values keep their bound spelling.
CREATE UNIQUE INDEX users_navidrome_username_lower_idx
    ON users (LOWER(navidrome_username));

-- +goose Down
DROP INDEX users_navidrome_username_lower_idx;
