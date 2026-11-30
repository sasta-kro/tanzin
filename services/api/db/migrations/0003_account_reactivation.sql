-- +goose Up
-- Records whether an account has ever been activated. Reenablement of a
-- disabled account returns a previously activated account to active, while a
-- never-activated account returns to pending so a fresh invitation can be
-- redeemed. Existing rows from earlier increments were active or disabled,
-- which implies prior activation.
ALTER TABLE users ADD COLUMN activated_at TIMESTAMPTZ;
UPDATE users SET activated_at = now() WHERE status <> 'pending';

-- +goose Down
ALTER TABLE users DROP COLUMN activated_at;
