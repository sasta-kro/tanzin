// Package accounts owns the Tanzin account lifecycle and invitations: the
// pending-to-active transition through invitation redemption, disablement,
// reenablement and upstream credential rotations. Every state change runs in
// one PostgreSQL transaction so activation, session revocation and invitation
// consumption cannot be observed half-applied.
//
// Lock ordering. Every transaction that touches both an account and its
// invitations or sessions locks the account row first (FOR UPDATE), then
// invitation rows, then session rows. Issuance, disablement, reenablement,
// rotation and redemption therefore serialize on the account row without
// deadlocking, and each transaction revalidates what it read before the
// lock. The engine credential check stays outside all locks.
//
// The music engine username binding is written exactly once, at account
// creation, and has no update path in this package or anywhere else in the
// API. See the contract description for the operator constraints that follow
// from the engine's username-only, ASCII-case-folded identity model.
package accounts

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"tanzin/api/gen/db"
)

// Store-level failures that map onto distinct public responses. Sentinel
// errors carry their fixed public detail text; unexpected database failures
// are returned unwrapped and surface as 500s.
var (
	// ErrNotFound means the account or invitation identifier is unknown.
	ErrNotFound = errors.New("accounts: not found")
	// ErrUsernameTaken means the engine username is already bound.
	ErrUsernameTaken = errors.New("Username is already bound to a Tanzin account.")
	// ErrAlreadyDisabled means disablement hit a disabled account.
	ErrAlreadyDisabled = errors.New("Account is already disabled.")
	// ErrNotDisabled means reenablement hit an account that is not disabled.
	ErrNotDisabled = errors.New("Account is not disabled.")
	// ErrNotPending means the account is not awaiting invitation redemption.
	ErrNotPending = errors.New("Account is not awaiting activation.")
	// ErrCredentialRotated means the account's credential epoch moved after
	// the invitation's credential check, so the checked credential is stale.
	ErrCredentialRotated = errors.New("Account credential changed after verification. Retry with the current credential.")
	// ErrInvitationUnknown means the presented token digest has no invitation.
	ErrInvitationUnknown = errors.New("Invitation not found.")
	// ErrInvitationExpired means the invitation passed its expiry.
	ErrInvitationExpired = errors.New("Invitation has expired.")
	// ErrInvitationRevoked means the invitation was revoked by an admin.
	ErrInvitationRevoked = errors.New("Invitation has been revoked.")
	// ErrInvitationRedeemed means the invitation was already used.
	ErrInvitationRedeemed = errors.New("Invitation has already been used.")
)

// Account is the store-level view of a Tanzin account row. The field order
// matches the generated user row projections so plain struct conversions
// apply. Whether an account ever activated is carried by the activated_at
// column and resolved inside the lifecycle statements.
type Account struct {
	ID                string
	NavidromeUsername string
	DisplayName       string
	Role              string
	Status            string
	CredentialEpoch   int64
	CreatedAt         time.Time
}

// SessionRevoker revokes an account's sessions on the queries bound to the
// caller's transaction, so disablement and credential rotation stay atomic
// with the session revocation they cause. Implementations must not run the
// revocation on a separate connection.
type SessionRevoker interface {
	RevokeAllSessionsForUserTx(ctx context.Context, queries *db.Queries, userID string) error
}

// Invitation is a stored invitation. The token itself is never retained;
// only its SHA-256 digest lives in the database.
type Invitation struct {
	ID            string
	AccountID     string
	Username      string
	DisplayName   string
	AccountStatus string
	CreatedAt     time.Time
	ExpiresAt     time.Time
	RedeemedAt    *time.Time
	RevokedAt     *time.Time
}

// Status classifies the invitation for admin listings.
func (i Invitation) Status() string {
	switch {
	case i.RedeemedAt != nil:
		return "redeemed"
	case i.RevokedAt != nil:
		return "revoked"
	case !time.Now().Before(i.ExpiresAt):
		return "expired"
	default:
		return "open"
	}
}

// Issued is the one-time response payload of a successful issuance. The token
// appears here and nowhere else.
type Issued struct {
	ID        string
	AccountID string
	Username  string
	ExpiresAt time.Time
	Token     string
}

// TokenIssuer generates an opaque invitation token and its database digest.
type TokenIssuer func() (token string, hash string)

// Store implements the account and invitation lifecycle on PostgreSQL.
type Store struct {
	pool     *pgxpool.Pool
	queries  *db.Queries
	revoke   SessionRevoker
	newToken TokenIssuer
}

func NewStore(pool *pgxpool.Pool, revoke SessionRevoker, newToken TokenIssuer) *Store {
	return &Store{
		pool:     pool,
		queries:  db.New(pool),
		revoke:   revoke,
		newToken: newToken,
	}
}

// Account reads one account by identifier.
func (s *Store) Account(ctx context.Context, id string) (Account, error) {
	row, err := s.queries.GetAccountById(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return Account{}, ErrNotFound
	}
	return Account(row), err
}

// Accounts lists accounts, bounded.
func (s *Store) Accounts(ctx context.Context) ([]Account, error) {
	rows, err := s.queries.ListAccounts(ctx)
	if err != nil {
		return nil, err
	}
	list := make([]Account, 0, len(rows))
	for _, row := range rows {
		list = append(list, Account(row))
	}
	return list, nil
}

// CreateAccount binds a new pending listener account to an engine username.
// The exact and case-folded unique indexes are the enforcement points for
// one binding per engine identity.
func (s *Store) CreateAccount(ctx context.Context, username, displayName string) (Account, error) {
	row, err := s.queries.CreateAccount(ctx, db.CreateAccountParams{
		ID:                newID(),
		NavidromeUsername: username,
		DisplayName:       displayName,
	})
	if err != nil {
		if pgErr := new(pgconn.PgError); errors.As(err, &pgErr) && pgErr.Code == pgerrcodeUniqueViolation {
			return Account{}, ErrUsernameTaken
		}
		return Account{}, err
	}
	return Account(row), nil
}

// Disable revokes all access in one transaction: the account row is locked
// first, then status moves to disabled, the credential epoch advances
// (closing in-flight logins and redemptions), sessions are revoked and open
// invitations are revoked.
func (s *Store) Disable(ctx context.Context, id string) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		locked, err := q.LockAccountById(ctx, id)
		if err != nil {
			return mapNotFound(err)
		}
		if locked.Status == "disabled" {
			return ErrAlreadyDisabled
		}
		if _, err := q.DisableAccount(ctx, id); err != nil {
			return err
		}
		if err := q.RevokeOpenInvitationsForUser(ctx, id); err != nil {
			return err
		}
		if err := s.revoke.RevokeAllSessionsForUserTx(ctx, q, id); err != nil {
			return err
		}
		row, err := q.GetAccountById(ctx, id)
		if err != nil {
			return err
		}
		account = newAccount(row)
		return nil
	})
	return account, err
}

// Enable returns a disabled account to service in one transaction. A
// previously activated account returns to active and must sign in again; a
// never-activated account returns to pending so a fresh invitation can be
// redeemed. Previous invitations are revoked in both cases and sessions stay
// revoked. The account row is locked first so concurrent lifecycle changes
// revalidate under the lock.
func (s *Store) Enable(ctx context.Context, id string) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		locked, err := q.LockAccountById(ctx, id)
		if err != nil {
			return mapNotFound(err)
		}
		if locked.Status != "disabled" {
			return ErrNotDisabled
		}
		if _, err := q.EnableAccount(ctx, id); err != nil {
			return err
		}
		if err := q.RevokeOpenInvitationsForUser(ctx, id); err != nil {
			return err
		}
		if err := s.revoke.RevokeAllSessionsForUserTx(ctx, q, id); err != nil {
			return err
		}
		row, err := q.GetAccountById(ctx, id)
		if err != nil {
			return err
		}
		account = newAccount(row)
		return nil
	})
	return account, err
}

// RotateCredential records an upstream password change done through the
// engine's private management path: the epoch advances and every live session
// dies in the same transaction.
func (s *Store) RotateCredential(ctx context.Context, id string) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		if _, err := q.LockAccountById(ctx, id); err != nil {
			return mapNotFound(err)
		}
		if _, err := q.BumpCredentialEpoch(ctx, id); err != nil {
			return err
		}
		if err := s.revoke.RevokeAllSessionsForUserTx(ctx, q, id); err != nil {
			return err
		}
		row, err := q.GetAccountById(ctx, id)
		if err != nil {
			return err
		}
		account = newAccount(row)
		return nil
	})
	return account, err
}

// PeekInvitation resolves the invited username and the account's credential
// epoch for a token digest without locking anything. The epoch is what the
// following engine credential check is pinned to: the guarded activation
// later refuses to run if the epoch moved. Unknown tokens return
// ErrInvitationUnknown.
func (s *Store) PeekInvitation(ctx context.Context, tokenHash string) (username string, credentialEpoch int64, err error) {
	row, err := s.queries.PeekInvitationByTokenHash(ctx, tokenHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, ErrInvitationUnknown
	}
	if err != nil {
		return "", 0, err
	}
	return row.NavidromeUsername, row.CredentialEpoch, nil
}

// Redeem consumes an open invitation and activates its pending account in one
// transaction. The credential check has already happened outside the
// transaction against the epoch reported by PeekInvitation. The account row
// is locked first, then the invitation row is locked and revalidated: the
// invitation may have been revoked while the account lock was awaited, and a
// credential epoch that moved since the check refuses the activation. The
// invitation row lock also serializes concurrent or repeated redemptions of
// one token, so exactly one call activates the account; the losers observe
// the winner's state and change nothing.
func (s *Store) Redeem(ctx context.Context, tokenHash string, checkedCredentialEpoch int64) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)

		// Resolve the bound account from the token digest before taking any
		// lock, so the account row is always the first lock acquired.
		peek, err := q.PeekInvitationByTokenHash(ctx, tokenHash)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrInvitationUnknown
		}
		if err != nil {
			return err
		}

		if _, err := q.LockAccountById(ctx, peek.UserID); err != nil {
			return mapNotFound(err)
		}
		invitation, err := q.LockInvitationByTokenHash(ctx, tokenHash)
		if err != nil {
			return mapNotFound(err)
		}
		// Revalidate the invitation under the locks: its state may have moved
		// while the account row lock was awaited.
		if invitation.RevokedAt.Valid {
			return ErrInvitationRevoked
		}
		if invitation.RedeemedAt.Valid {
			return ErrInvitationRedeemed
		}
		if !time.Now().Before(invitation.ExpiresAt) {
			return ErrInvitationExpired
		}
		activated, err := q.ActivateAccountForRedemption(ctx, db.ActivateAccountForRedemptionParams{
			ID:              peek.UserID,
			CredentialEpoch: checkedCredentialEpoch,
		})
		if err != nil {
			return err
		}
		if activated == 0 {
			row, rowErr := q.GetAccountById(ctx, peek.UserID)
			if rowErr != nil {
				return rowErr
			}
			if row.Status != "pending" {
				return ErrNotPending
			}
			return ErrCredentialRotated
		}
		consumed, err := q.RedeemInvitation(ctx, invitation.ID)
		if err != nil {
			return err
		}
		if consumed == 0 {
			return ErrInvitationRedeemed
		}
		row, err := q.GetAccountById(ctx, peek.UserID)
		if err != nil {
			return err
		}
		account = newAccount(row)
		return nil
	})
	return account, err
}

// IssueInvitation creates one open invitation for a pending account in one
// transaction. The account row is locked first, so simultaneous issuers
// serialize and each supersedes the invitations the previous one inserted:
// an account holds at most one open invitation at any time. The engine
// credential check stays outside this lock by contract.
func (s *Store) IssueInvitation(ctx context.Context, accountID, createdBy string, ttl time.Duration) (Issued, error) {
	var issued Issued
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		locked, err := q.LockAccountById(ctx, accountID)
		if err != nil {
			return mapNotFound(err)
		}
		if locked.Status != "pending" {
			return ErrNotPending
		}
		if err := q.RevokeOpenInvitationsForUser(ctx, accountID); err != nil {
			return err
		}
		token, hash := s.newToken()
		row, err := q.CreateInvitation(ctx, db.CreateInvitationParams{
			ID:        newID(),
			UserID:    accountID,
			TokenHash: hash,
			CreatedBy: createdBy,
			ExpiresAt: time.Now().Add(ttl),
		})
		if err != nil {
			return err
		}
		account, err := q.GetAccountById(ctx, accountID)
		if err != nil {
			return err
		}
		issued = Issued{
			ID:        row.ID,
			AccountID: accountID,
			Username:  account.NavidromeUsername,
			ExpiresAt: row.ExpiresAt,
			Token:     token,
		}
		return nil
	})
	return issued, err
}

// Invitations lists invitations with their bound account identity, bounded.
func (s *Store) Invitations(ctx context.Context) ([]Invitation, error) {
	rows, err := s.queries.ListInvitations(ctx)
	if err != nil {
		return nil, err
	}
	invitations := make([]Invitation, 0, len(rows))
	for _, row := range rows {
		invitations = append(invitations, Invitation{
			ID:            row.ID,
			AccountID:     row.UserID,
			Username:      row.NavidromeUsername,
			DisplayName:   row.DisplayName,
			AccountStatus: row.AccountStatus,
			CreatedAt:     row.CreatedAt,
			ExpiresAt:     row.ExpiresAt,
			RedeemedAt:    timestamptz(row.RedeemedAt),
			RevokedAt:     timestamptz(row.RevokedAt),
		})
	}
	return invitations, nil
}

// RevokeInvitation revokes an open invitation. Redeemed invitations refuse
// revocation because revocation cannot undo an activation. Revoking an
// already revoked invitation is the idempotent outcome.
func (s *Store) RevokeInvitation(ctx context.Context, id string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		invitation, err := q.LockInvitationById(ctx, id)
		if err != nil {
			return mapNotFound(err)
		}
		if invitation.RedeemedAt.Valid {
			return ErrInvitationRedeemed
		}
		if _, err := q.RevokeInvitation(ctx, id); err != nil {
			return err
		}
		return nil
	})
}

func mapNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// newAccount converts a generated account projection. Explicit conversion:
// the generated row and table types carry the same fields in different
// orders, so named-type conversion does not apply.
func newAccount(row db.GetAccountByIdRow) Account {
	return Account{
		ID:                row.ID,
		NavidromeUsername: row.NavidromeUsername,
		DisplayName:       row.DisplayName,
		Role:              row.Role,
		Status:            row.Status,
		CredentialEpoch:   row.CredentialEpoch,
		CreatedAt:         row.CreatedAt,
	}
}

func timestamptz(value pgtype.Timestamptz) *time.Time {
	if !value.Valid {
		return nil
	}
	return &value.Time
}

// pgerrcodeUniqueViolation is PostgreSQL's unique_violation class 23 code,
// kept local to avoid a dependency on the pgerrcode helper package.
const pgerrcodeUniqueViolation = "23505"

// newID returns a UUID string for account and invitation rows. UUIDs keep the
// identifiers opaque and collision-free without a central allocator.
func newID() string {
	id, err := uuid.NewRandom()
	if err != nil {
		panic("accounts: uuid generation: " + err.Error())
	}
	return id.String()
}
