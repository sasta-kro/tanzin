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

// NewToken generates an opaque session token and its database-side hash.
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

// CreateSession persists a new session for the user and returns the token to
// place in the cookie.
func (s *Store) CreateSession(ctx context.Context, userID string) (string, error) {
	token, hash := NewToken()
	expires := time.Now().Add(s.ttl)
	err := s.queries.CreateSession(ctx, db.CreateSessionParams{
		ID:        newSessionID(),
		UserID:    userID,
		TokenHash: hash,
		ExpiresAt: expires,
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

// Resolve validates a presented token and returns the mapped identity.
// Expired, revoked and disabled-account sessions all fail the same way.
func (s *Store) Resolve(ctx context.Context, token string) (Session, error) {
	sum := sha256.Sum256([]byte(token))
	row, err := s.queries.GetSessionWithUserByTokenHash(ctx, hex.EncodeToString(sum[:]))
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

// GetUserByNavidromeUsername loads the Tanzin account mapped to a music
// engine username. Unknown accounts return pgx.ErrNoRows.
func (s *Store) GetUserByNavidromeUsername(ctx context.Context, username string) (db.User, error) {
	return s.queries.GetUserByNavidromeUsername(ctx, username)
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
