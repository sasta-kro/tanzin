// Package accounts owns the Tanzin account lifecycle and invitations: the
// pending-to-active transition through invitation redemption, disablement,
// reenablement and upstream credential rotations. Every state change runs in
// one PostgreSQL transaction so activation, session revocation and invitation
// consumption cannot be observed half-applied.
//
// The music engine username binding is written exactly once, at account
// creation, and has no update path in this package or anywhere else in the
// API. See the contract description for the operator constraints that follow
// from the engine's username-only identity model.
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
// apply.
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
// The unique constraint is the enforcement point for one binding per username.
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

// Disable revokes all access in one transaction: status to disabled, the
// credential epoch forward (closing in-flight logins), sessions revoked and
// open invitations revoked. Lock order is invitations, then the account, then
// sessions, matching redemption so concurrent disablement and redemption
// serialize without deadlocking.
func (s *Store) Disable(ctx context.Context, id string) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		if err := q.RevokeOpenInvitationsForUser(ctx, id); err != nil {
			return err
		}
		rows, err := q.DisableAccount(ctx, id)
		if err != nil {
			return err
		}
		if rows == 0 {
			if _, err := q.GetAccountById(ctx, id); err != nil {
				return mapNotFound(err)
			}
			return ErrAlreadyDisabled
		}
		if err := s.revoke.RevokeAllSessionsForUserTx(ctx, q, id); err != nil {
			return err
		}
		row, err := q.GetAccountById(ctx, id)
		if err != nil {
			return err
		}
		account = Account(row)
		return nil
	})
	return account, err
}

// Enable moves a disabled account back to active. Sessions stay revoked, so
// the holder needs a fresh login; the epoch bump from disablement already
// rejects any login that raced the disable-enable window.
func (s *Store) Enable(ctx context.Context, id string) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		rows, err := q.EnableAccount(ctx, id)
		if err != nil {
			return err
		}
		if rows == 0 {
			if _, err := q.GetAccountById(ctx, id); err != nil {
				return mapNotFound(err)
			}
			return ErrNotDisabled
		}
		row, err := q.GetAccountById(ctx, id)
		if err != nil {
			return err
		}
		account = Account(row)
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
		rows, err := q.BumpCredentialEpoch(ctx, id)
		if err != nil {
			return err
		}
		// The epoch bump has no status predicate, so zero rows means the
		// account identifier is unknown.
		if rows == 0 {
			return ErrNotFound
		}
		if err := s.revoke.RevokeAllSessionsForUserTx(ctx, q, id); err != nil {
			return err
		}
		row, err := q.GetAccountById(ctx, id)
		if err != nil {
			return err
		}
		account = Account(row)
		return nil
	})
	return account, err
}

// PeekInvitation resolves the invited username for a token digest without
// locking anything. Unknown tokens return ErrInvitationUnknown.
func (s *Store) PeekInvitation(ctx context.Context, tokenHash string) (string, error) {
	row, err := s.queries.PeekInvitationByTokenHash(ctx, tokenHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrInvitationUnknown
	}
	return row.NavidromeUsername, err
}

// Redeem consumes an open invitation and activates its pending account in one
// transaction. The invitation row is locked first, so concurrent or repeated
// redemptions of one token serialize and exactly one call activates the
// account; the losers observe the winner's state and change nothing. A
// mismatched credential never reaches this method and consumes nothing.
func (s *Store) Redeem(ctx context.Context, tokenHash string) (Account, error) {
	var account Account
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		invitation, err := q.LockInvitationByTokenHash(ctx, tokenHash)
		if err != nil {
			return mapNotFound(err)
		}
		if invitation.RevokedAt.Valid {
			return ErrInvitationRevoked
		}
		if invitation.RedeemedAt.Valid {
			return ErrInvitationRedeemed
		}
		if !time.Now().Before(invitation.ExpiresAt) {
			return ErrInvitationExpired
		}
		activated, err := q.ActivateAccountForRedemption(ctx, invitation.UserID)
		if err != nil {
			return err
		}
		if activated == 0 {
			return ErrNotPending
		}
		consumed, err := q.RedeemInvitation(ctx, invitation.ID)
		if err != nil {
			return err
		}
		if consumed == 0 {
			return ErrInvitationRedeemed
		}
		row, err := q.GetAccountById(ctx, invitation.UserID)
		if err != nil {
			return err
		}
		account = Account(row)
		return nil
	})
	return account, err
}

// IssueInvitation creates one open invitation for a pending account in one
// transaction. The account's other open invitations are revoked first, so an
// account holds at most one live invitation. Lock order is invitations, then
// the account row, matching disablement.
func (s *Store) IssueInvitation(ctx context.Context, accountID, createdBy string, ttl time.Duration) (Issued, error) {
	var issued Issued
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		if err := q.RevokeOpenInvitationsForUser(ctx, accountID); err != nil {
			return err
		}
		locked, err := q.LockAccountById(ctx, accountID)
		if err != nil {
			return mapNotFound(err)
		}
		if locked.Status != "pending" {
			return ErrNotPending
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
