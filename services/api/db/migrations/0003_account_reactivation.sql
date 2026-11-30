-- +goose Up
-- Records whether an account has ever been activated. Reenablement of a
-- disabled account returns a previously activated account to active, while a
-- never-activated account returns to pending so a fresh invitation can be
-- redeemed. An existing active account or session attests prior activation.
-- A disabled account without that evidence must redeem before activation.
ALTER TABLE users ADD COLUMN activated_at TIMESTAMPTZ;
UPDATE users AS u
SET activated_at = u.created_at
WHERE u.status = 'active'
   OR EXISTS (SELECT 1 FROM sessions AS s WHERE s.user_id = u.id);

-- +goose Down
ALTER TABLE users DROP COLUMN activated_at;
