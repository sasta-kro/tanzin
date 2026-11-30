-- +goose Up
-- Increment 02: invitations and account administration.
--
-- pending marks a bound-but-not-activated account: a Navidrome identity with a
-- Tanzin row awaiting invitation redemption. Disabled accounts were active
-- once (or were parked before redemption by an operator) and must never be
-- activated by redemption; only pending accounts activate.
ALTER TABLE users DROP CONSTRAINT users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check
    CHECK (status IN ('pending', 'active', 'disabled'));

-- Monotonic per-account credential generation. Login records the epoch it
-- read before the credential check and the guarded session insert rejects any
-- epoch change, so a credential check that raced an operator password reset
-- or disablement cannot issue a session afterwards.
ALTER TABLE users ADD COLUMN credential_epoch BIGINT NOT NULL DEFAULT 0;

CREATE TABLE invitations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    redeemed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);

CREATE INDEX invitations_user_id_idx ON invitations (user_id);

-- +goose Down
DROP TABLE invitations;
ALTER TABLE users DROP COLUMN credential_epoch;
DELETE FROM users WHERE status = 'pending';
ALTER TABLE users DROP CONSTRAINT users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check
    CHECK (status IN ('active', 'disabled'));
