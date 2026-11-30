-- name: GetUserByNavidromeUsername :one
-- Case-folded lookup. The engine matches usernames with SQLite COLLATE
-- NOCASE, so Tanzin resolves logins against the folded spelling while the
-- stored binding keeps its bound form. The folded unique index backs this
-- scan.
SELECT id, navidrome_username, display_name, role, status, credential_epoch, created_at
FROM users
WHERE translate(navidrome_username, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') =
      translate($1, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
LIMIT 1;

-- name: GetAccountById :one
SELECT id, navidrome_username, display_name, role, status, credential_epoch, created_at
FROM users
WHERE id = $1
LIMIT 1;

-- name: ListAccounts :many
SELECT id, navidrome_username, display_name, role, status, credential_epoch, created_at
FROM users
ORDER BY created_at ASC, id ASC
LIMIT 200;

-- name: CreateAccount :one
-- Creates a pending Tanzin account bound to a music engine identity. The
-- unique constraint on navidrome_username is the stable-identity guard: the
-- binding is server-controlled and has no update path.
INSERT INTO users (id, navidrome_username, display_name, role, status)
VALUES ($1, $2, $3, 'listener', 'pending')
RETURNING id, navidrome_username, display_name, role, status, credential_epoch, created_at;

-- name: LockAccountById :one
-- Row lock for multi-step account transitions. Acquiring it serializes
-- issuance against disablement and reenablement against login guards.
SELECT id, status
FROM users
WHERE id = $1
FOR UPDATE;

-- name: DisableAccount :execrows
-- Disables an account and advances its credential epoch. Only pending and
-- active accounts disable; an already disabled account matches zero rows so
-- callers treat repeated disablement as a conflict rather than silently
-- rotating epoch state again.
UPDATE users
SET status = 'disabled',
    credential_epoch = credential_epoch + 1
WHERE id = $1
  AND status IN ('pending', 'active');

-- name: EnableAccount :execrows
-- Reenables a disabled account. A previously activated account returns to
-- active; a never-activated account returns to pending so a fresh invitation
-- must be redeemed. Existing sessions stay revoked either way: they were
-- revoked at disablement and reenablement never restores them.
UPDATE users
SET status = CASE WHEN activated_at IS NULL THEN 'pending' ELSE 'active' END
WHERE id = $1
  AND status = 'disabled';

-- name: BumpCredentialEpoch :execrows
-- Records that the upstream credential changed (operator password reset done
-- through the music engine's management path). Callers revoke sessions in the
-- same transaction.
UPDATE users
SET credential_epoch = credential_epoch + 1
WHERE id = $1;
