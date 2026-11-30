-- name: LockInvitationByTokenHash :one
-- Row lock for redemption. Concurrent redemptions of the same token serialize
-- here; the loser observes the winner's redeemed_at and consumes nothing.
SELECT id, user_id, created_at, expires_at, redeemed_at, revoked_at
FROM invitations
WHERE token_hash = $1
FOR UPDATE;

-- name: PeekInvitationByTokenHash :one
-- Unlocked read used only to resolve the invited username for the credential
-- check before redemption opens its transaction. All state validation still
-- happens under the row lock inside RedeemInvitation.
SELECT i.user_id, u.navidrome_username
FROM invitations AS i
JOIN users AS u ON u.id = i.user_id
WHERE i.token_hash = $1
LIMIT 1;

-- name: LockInvitationById :one
SELECT id, user_id, created_at, expires_at, redeemed_at, revoked_at
FROM invitations
WHERE id = $1
FOR UPDATE;

-- name: GetInvitationById :one
SELECT
    i.id,
    i.user_id,
    u.navidrome_username,
    u.display_name,
    u.status AS account_status,
    i.created_at,
    i.expires_at,
    i.redeemed_at,
    i.revoked_at
FROM invitations AS i
JOIN users AS u ON u.id = i.user_id
WHERE i.id = $1
LIMIT 1;

-- name: ListInvitations :many
SELECT
    i.id,
    i.user_id,
    u.navidrome_username,
    u.display_name,
    u.status AS account_status,
    i.created_at,
    i.expires_at,
    i.redeemed_at,
    i.revoked_at
FROM invitations AS i
JOIN users AS u ON u.id = i.user_id
ORDER BY i.created_at DESC, i.id DESC
LIMIT 200;

-- name: CreateInvitation :one
INSERT INTO invitations (id, user_id, token_hash, created_by, expires_at)
VALUES ($1, $2, $3, $4, $5)
RETURNING id, user_id, created_at, expires_at, redeemed_at, revoked_at;

-- name: RedeemInvitation :execrows
-- Marks one invitation redeemed. The caller holds the row lock and has
-- verified the open state; zero rows means the state moved concurrently.
UPDATE invitations
SET redeemed_at = now()
WHERE id = $1
  AND redeemed_at IS NULL
  AND revoked_at IS NULL;

-- name: RevokeInvitation :execrows
-- Revokes an open invitation. Zero rows covers unknown, redeemed and
-- already-revoked invitations.
UPDATE invitations
SET revoked_at = now()
WHERE id = $1
  AND redeemed_at IS NULL
  AND revoked_at IS NULL;

-- name: ActivateAccountForRedemption :execrows
-- The redemption-side activation guard. Runs inside the redemption
-- transaction after the invitation row is locked: an account that was
-- disabled, reenabled or already activated concurrently no longer matches,
-- so the transaction aborts without consuming the invitation.
UPDATE users
SET status = 'active'
WHERE id = $1
  AND status = 'pending';

-- name: RevokeOpenInvitationsForUser :exec
-- Supersedes an account's open invitations. Issuance uses it so an account
-- holds at most one open invitation; disablement uses it for hygiene (the
-- status guard in ActivateAccountForRedemption already blocks redemption for
-- disabled accounts).
UPDATE invitations
SET revoked_at = now()
WHERE user_id = $1
  AND redeemed_at IS NULL
  AND revoked_at IS NULL;
