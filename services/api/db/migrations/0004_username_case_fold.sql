-- +goose Up
-- The music engine matches usernames with SQLite COLLATE NOCASE, which folds
-- ASCII case. Without a folded uniqueness boundary, Tanzin could bind
-- "Alice" and "alice" as two accounts that the engine treats as one identity.
-- Fold only ASCII letters to preserve distinct non-ASCII engine identities.
-- Stored values keep their bound spelling.
CREATE UNIQUE INDEX users_navidrome_username_folded_idx
    ON users (translate(navidrome_username, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'));

-- +goose Down
DROP INDEX users_navidrome_username_folded_idx;
