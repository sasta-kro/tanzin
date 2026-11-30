package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"tanzin/api/gen/db"
)

// ErrNoSession is returned when a token does not resolve to a valid session.
// It covers missing, unknown, expired, revoked sessions and sessions of
// disabled accounts, so callers emit one uniform failure.
var ErrNoSession = errors.New("no valid session")

// ErrStaleAccountState is returned when the guarded session insert matched no
// account row: the account state read before the credential check is no longer
// current because the account was disabled, reenabled or its credential epoch
// advanced in between. Login treats it like any other rejection and never
// issues a session.
var ErrStaleAccountState = errors.New("stale account state")

type sessionContextKey struct{}

// WithSession attaches the resolved session to the request context.
func WithSession(ctx context.Context, s Session) context.Context {
	return context.WithValue(ctx, sessionContextKey{}, s)
}

// SessionFromContext returns the session attached by the handler after a
// successful Resolve.
func SessionFromContext(ctx context.Context) (Session, bool) {
	s, ok := ctx.Value(sessionContextKey{}).(Session)
	return s, ok
}

func newSessionID() string { return uuid.NewString() }

// Session is the resolved identity of a valid session.
type Session struct {
	SessionID   string
	UserID      string
	Username    string
	DisplayName string
	Role        string
}

// SessionEntry describes one active session for management listings. It never
// carries the token or its hash.
type SessionEntry struct {
	ID        string    `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// Store manages revocable server-side sessions in PostgreSQL. Only the SHA-256
// hash of the opaque token is persisted, so a database leak does not expose
// usable cookies.
type Store struct {
	queries *db.Queries
	ttl     time.Duration
}

func NewStore(pool db.DBTX, ttl time.Duration) *Store {
	return &Store{queries: db.New(pool), ttl: ttl}
}

func (s *Store) TTL() time.Duration { return s.ttl }

// NewToken generates an opaque token and its database-side hash. Session
// cookies and invitation tokens share this discipline: high-entropy value,
// only the SHA-256 digest persisted.
func NewToken() (token string, hash string) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		// crypto/rand failing is unrecoverable for session security.
		panic("auth: crypto/rand unavailable: " + err.Error())
	}
	token = base64.RawURLEncoding.EncodeToString(buf)
	sum := sha256.Sum256([]byte(token))
	return token, hex.EncodeToString(sum[:])
}

// TokenHash returns the digest form of a presented token.
func TokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// CreateSessionForState persists a new session for the user and returns the
// token to place in the cookie. The insert re-checks the account state that
// the caller read before its engine credential check, so a check that raced a
// disablement, reenablement or credential rotation cannot issue a session.
func (s *Store) CreateSessionForState(ctx context.Context, userID string, credentialEpoch int64) (string, error) {
	token, hash := NewToken()
	expires := time.Now().Add(s.ttl)
	rows, err := s.queries.CreateSessionForUserState(ctx, db.CreateSessionForUserStateParams{
		SessionID:       newSessionID(),
		UserID:          userID,
		TokenHash:       hash,
		ExpiresAt:       expires,
		CredentialEpoch: credentialEpoch,
	})
	if err != nil {
		return "", err
	}
	if rows == 0 {
		return "", ErrStaleAccountState
	}
	return token, nil
}

// Resolve validates a presented token and returns the mapped identity.
// Expired, revoked and disabled-account sessions all fail the same way.
func (s *Store) Resolve(ctx context.Context, token string) (Session, error) {
	row, err := s.queries.GetSessionWithUserByTokenHash(ctx, TokenHash(token))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Session{}, ErrNoSession
		}
		return Session{}, err
	}
	return Session{
		SessionID:   row.SessionID,
		UserID:      row.UserID,
		Username:    row.NavidromeUsername,
		DisplayName: row.DisplayName,
		Role:        row.Role,
	}, nil
}

// Revoke invalidates a session immediately. Replaying the same cookie fails
// from that point on.
func (s *Store) Revoke(ctx context.Context, sessionID string) error {
	return s.queries.RevokeSession(ctx, sessionID)
}

// ListSessionsForUser returns the account's active sessions, newest first.
func (s *Store) ListSessionsForUser(ctx context.Context, userID string) ([]SessionEntry, error) {
	rows, err := s.queries.ListActiveSessionsByUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	entries := make([]SessionEntry, 0, len(rows))
	for _, row := range rows {
		entries = append(entries, SessionEntry{
			ID:        row.ID,
			CreatedAt: row.CreatedAt,
			ExpiresAt: row.ExpiresAt,
		})
	}
	return entries, nil
}

// RevokeSessionForUser revokes one session of one account and reports whether
// a live session matched. Unknown, foreign and already-revoked identifiers all
// report false, so callers answer unknown-resource failures uniformly.
func (s *Store) RevokeSessionForUser(ctx context.Context, sessionID, userID string) (bool, error) {
	rows, err := s.queries.RevokeSessionForUser(ctx, db.RevokeSessionForUserParams{
		ID:     sessionID,
		UserID: userID,
	})
	if err != nil {
		return false, err
	}
	return rows > 0, nil
}

// RevokeAllSessionsForUserTx revokes every live session of one account on the
// transaction-bound queries the accounts package passes in. Running inside
// the caller's transaction keeps disablement and credential rotation atomic
// with the revocations they require.
func (s *Store) RevokeAllSessionsForUserTx(ctx context.Context, queries *db.Queries, userID string) error {
	return queries.RevokeAllSessionsForUser(ctx, userID)
}

// GetUserByNavidromeUsername loads the Tanzin account mapped to a music
// engine username. Unknown accounts return pgx.ErrNoRows.
func (s *Store) GetUserByNavidromeUsername(ctx context.Context, username string) (db.User, error) {
	row, err := s.queries.GetUserByNavidromeUsername(ctx, username)
	if err != nil {
		return db.User{}, err
	}
	// Explicit projection: the generated row and table types carry the same
	// fields in different orders, so named-type conversion does not apply.
	return db.User{
		ID:                row.ID,
		NavidromeUsername: row.NavidromeUsername,
		DisplayName:       row.DisplayName,
		Role:              row.Role,
		Status:            row.Status,
		CredentialEpoch:   row.CredentialEpoch,
		CreatedAt:         row.CreatedAt,
	}, nil
}

// Sweep deletes sessions that expired more than seven days ago. It runs
// opportunistically at login to bound table growth without a scheduler.
func (s *Store) Sweep(ctx context.Context) {
	_ = s.queries.DeleteExpiredSessions(ctx)
}

// SetSessionCookie issues the opaque session cookie. Browser semantics live
// here so a future token-based client flow does not inherit them.
func SetSessionCookie(w http.ResponseWriter, name, token string, ttl time.Duration, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    token,
		Path:     "/",
		MaxAge:   int(ttl.Seconds()),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// ClearSessionCookie expires the session cookie.
func ClearSessionCookie(w http.ResponseWriter, name string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}
