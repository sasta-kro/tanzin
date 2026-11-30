-- name: CreateSession :exec
INSERT INTO sessions (id, user_id, token_hash, expires_at)
VALUES ($1, $2, $3, $4);

-- name: CreateSessionForUserState :execrows
-- Guarded session creation for login. The credential check runs outside any
-- transaction, so between reading the account state and issuing the session
-- an operator may have disabled the account, rotated its credential epoch or
-- reenabled it. Re-checking the exact state inside the INSERT closes that
-- race: zero rows means the checked credential is stale and no session is
-- issued. The FOR SHARE row lock serializes this statement against the
-- lifecycle writes: if a rotation or disablement commits first, the lock
-- wait ends in an EvalPlanQual re-check against the updated row and the
-- insert is filtered out; if the insert locks first, the lifecycle write
-- waits for this statement to commit and its session sweep revokes the row.
INSERT INTO sessions (id, user_id, token_hash, expires_at)
SELECT sqlc.arg('session_id'), u.id, sqlc.arg('token_hash'), sqlc.arg('expires_at')
FROM users AS u
WHERE u.id = sqlc.arg('user_id')
  AND u.status = 'active'
  AND u.credential_epoch = sqlc.arg('credential_epoch')
FOR SHARE OF u;

-- name: GetSessionWithUserByTokenHash :one
SELECT
    s.id AS session_id,
    s.expires_at,
    s.revoked_at,
    u.id AS user_id,
    u.navidrome_username,
    u.display_name,
    u.role,
    u.status
FROM sessions AS s
JOIN users AS u ON u.id = s.user_id
WHERE s.token_hash = $1
  AND s.revoked_at IS NULL
  AND s.expires_at > now()
  AND u.status = 'active'
LIMIT 1;

-- name: RevokeSession :exec
UPDATE sessions
SET revoked_at = now()
WHERE id = $1
  AND revoked_at IS NULL;

-- name: RevokeSessionForUser :execrows
-- Revokes one session of one account. Used for self-service revocation and
-- admin revocation; zero rows covers unknown, foreign and already-revoked
-- sessions alike.
UPDATE sessions
SET revoked_at = now()
WHERE id = $1
  AND user_id = $2
  AND revoked_at IS NULL;

-- name: ListActiveSessionsByUser :many
SELECT id, created_at, expires_at
FROM sessions
WHERE user_id = $1
  AND revoked_at IS NULL
  AND expires_at > now()
ORDER BY created_at DESC, id DESC
LIMIT 200;

-- name: RevokeAllSessionsForUser :exec
UPDATE sessions
SET revoked_at = now()
WHERE user_id = $1
  AND revoked_at IS NULL;

-- name: DeleteExpiredSessions :exec
DELETE FROM sessions
WHERE expires_at < now() - interval '7 days';
