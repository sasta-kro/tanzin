package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"tanzin/api/gen/db"
	"tanzin/api/internal/accounts"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/ratelimit"
)

type stubStore struct {
	users         map[string]db.User
	sessions      map[string]auth.Session
	revoked       map[string]bool
	staleByUser   map[string]bool
	lastRevoked   string
	nextSessionID int
}

func newStubStore(users map[string]db.User) *stubStore {
	return &stubStore{
		users:       users,
		sessions:    map[string]auth.Session{},
		revoked:     map[string]bool{},
		staleByUser: map[string]bool{},
	}
}

// GetUserByNavidromeUsername mirrors the case-folded lookup of the real
// query: ASCII case differences resolve to the bound account.
func (s *stubStore) GetUserByNavidromeUsername(_ context.Context, username string) (db.User, error) {
	for bound, user := range s.users {
		if foldEngineUsername(bound) == foldEngineUsername(username) {
			return user, nil
		}
	}
	return db.User{}, pgx.ErrNoRows
}

// CreateSessionForState mirrors the guarded insert: a stale epoch (or any
// state mismatch recorded by the test) issues no session.
func (s *stubStore) CreateSessionForState(_ context.Context, userID string, credentialEpoch int64) (string, error) {
	for _, user := range s.users {
		if user.ID != userID {
			continue
		}
		if user.Status != "active" || user.CredentialEpoch != credentialEpoch || s.staleByUser[user.NavidromeUsername] {
			return "", auth.ErrStaleAccountState
		}
		token := "token-for-" + user.NavidromeUsername
		s.sessions[token] = auth.Session{SessionID: user.ID, UserID: userID, Username: user.NavidromeUsername, Role: user.Role}
		return token, nil
	}
	return "", auth.ErrStaleAccountState
}

func (s *stubStore) Resolve(_ context.Context, token string) (auth.Session, error) {
	if session, ok := s.sessions[token]; ok && !s.revoked[session.SessionID] {
		return session, nil
	}
	return auth.Session{}, auth.ErrNoSession
}

func (s *stubStore) Revoke(_ context.Context, sessionID string) error {
	s.revoked[sessionID] = true
	s.lastRevoked = sessionID
	return nil
}

func (s *stubStore) ListSessionsForUser(_ context.Context, userID string) ([]auth.SessionEntry, error) {
	entries := []auth.SessionEntry{}
	for _, session := range s.sessions {
		if session.UserID == userID && !s.revoked[session.SessionID] {
			entries = append(entries, auth.SessionEntry{ID: session.SessionID})
		}
	}
	return entries, nil
}

func (s *stubStore) RevokeSessionForUser(_ context.Context, sessionID, userID string) (bool, error) {
	for _, session := range s.sessions {
		if session.SessionID == sessionID && session.UserID == userID && !s.revoked[session.SessionID] {
			s.revoked[session.SessionID] = true
			return true, nil
		}
	}
	return false, nil
}

func (s *stubStore) Sweep(_ context.Context) {}

func (s *stubStore) TTL() time.Duration { return 30 * 24 * time.Hour }

// revokeAll mirrors the transaction-scoped revocation the accounts store
// performs for disablement and credential rotation.
func (s *stubStore) revokeAllSessions(userID string) {
	for _, session := range s.sessions {
		if session.UserID == userID {
			s.revoked[session.SessionID] = true
		}
	}
}

// stubAccounts is the admin-boundary fake for the account lifecycle.
type stubAccounts struct {
	users       map[string]db.User
	invitations map[string]stubInvitation
	store       *stubStore
}

type stubInvitation struct {
	tokenHash string
	userID    string
	username  string
	revoked   bool
	redeemed  bool
}

func newStubAccounts(users map[string]db.User, store *stubStore) *stubAccounts {
	return &stubAccounts{users: users, invitations: map[string]stubInvitation{}, store: store}
}

// accountOf converts the shared fixture map entries to the store-level type.
func accountOf(user db.User) accounts.Account {
	return accounts.Account{
		ID:                user.ID,
		NavidromeUsername: user.NavidromeUsername,
		DisplayName:       user.DisplayName,
		Role:              user.Role,
		Status:            user.Status,
		CredentialEpoch:   user.CredentialEpoch,
		CreatedAt:         user.CreatedAt,
	}
}

func (s *stubAccounts) Account(_ context.Context, id string) (accounts.Account, error) {
	for _, user := range s.users {
		if user.ID == id {
			return accountOf(user), nil
		}
	}
	return accounts.Account{}, accounts.ErrNotFound
}

func (s *stubAccounts) Accounts(_ context.Context) ([]accounts.Account, error) {
	list := []accounts.Account{}
	for _, user := range s.users {
		list = append(list, accountOf(user))
	}
	return list, nil
}

func (s *stubAccounts) CreateAccount(_ context.Context, username, displayName string) (accounts.Account, error) {
	for _, user := range s.users {
		if user.NavidromeUsername == username {
			return accounts.Account{}, accounts.ErrUsernameTaken
		}
	}
	user := db.User{ID: uuid.Must(uuid.NewRandom()).String(), NavidromeUsername: username, DisplayName: displayName, Role: "listener", Status: "pending"}
	s.users[username] = user
	return accountOf(user), nil
}

func (s *stubAccounts) Disable(_ context.Context, id string) (accounts.Account, error) {
	return s.withUser(id, func(user db.User) (accounts.Account, error) {
		if user.Status == "disabled" {
			return accounts.Account{}, accounts.ErrAlreadyDisabled
		}
		user.Status = "disabled"
		user.CredentialEpoch++
		s.users[user.NavidromeUsername] = user
		if s.store != nil {
			s.store.revokeAllSessions(user.ID)
		}
		return accountOf(user), nil
	})
}

func (s *stubAccounts) Enable(_ context.Context, id string) (accounts.Account, error) {
	return s.withUser(id, func(user db.User) (accounts.Account, error) {
		if user.Status != "disabled" {
			return accounts.Account{}, accounts.ErrNotDisabled
		}
		if user.ActivatedAt.Valid {
			user.Status = "active"
		} else {
			user.Status = "pending"
		}
		s.users[user.NavidromeUsername] = user
		for key, invitation := range s.invitations {
			if invitation.userID == user.ID && !invitation.revoked && !invitation.redeemed {
				invitation.revoked = true
				s.invitations[key] = invitation
			}
		}
		if s.store != nil {
			s.store.revokeAllSessions(user.ID)
		}
		return accountOf(user), nil
	})
}

func (s *stubAccounts) RotateCredential(_ context.Context, id string) (accounts.Account, error) {
	return s.withUser(id, func(user db.User) (accounts.Account, error) {
		user.CredentialEpoch++
		s.users[user.NavidromeUsername] = user
		if s.store != nil {
			s.store.revokeAllSessions(user.ID)
		}
		return accountOf(user), nil
	})
}

func (s *stubAccounts) IssueInvitation(_ context.Context, accountID, _ string, _ time.Duration) (accounts.Issued, error) {
	for _, user := range s.users {
		if user.ID == accountID {
			if user.Status != "pending" {
				return accounts.Issued{}, accounts.ErrNotPending
			}
			// Supersede the account's other open invitations so at most one
			// stays redeemable, mirroring the store transaction.
			for key, invitation := range s.invitations {
				if invitation.userID == user.ID && !invitation.revoked && !invitation.redeemed {
					invitation.revoked = true
					s.invitations[key] = invitation
				}
			}
			token := "invite-token-for-" + user.NavidromeUsername
			s.invitations[token] = stubInvitation{tokenHash: auth.TokenHash(token), userID: user.ID, username: user.NavidromeUsername}
			return accounts.Issued{
				ID:        uuid.Must(uuid.NewRandom()).String(),
				AccountID: user.ID,
				Username:  user.NavidromeUsername,
				Token:     token,
			}, nil
		}
	}
	return accounts.Issued{}, accounts.ErrNotFound
}

func (s *stubAccounts) Invitations(_ context.Context) ([]accounts.Invitation, error) {
	return []accounts.Invitation{}, nil
}

func (s *stubAccounts) RevokeInvitation(_ context.Context, id string) error {
	for key, invitation := range s.invitations {
		if "inv-"+invitation.username == id {
			if invitation.redeemed {
				return accounts.ErrInvitationRedeemed
			}
			invitation.revoked = true
			s.invitations[key] = invitation
			return nil
		}
	}
	return accounts.ErrNotFound
}

func (s *stubAccounts) PeekInvitation(_ context.Context, tokenHash string) (string, int64, error) {
	for _, invitation := range s.invitations {
		if invitation.tokenHash == tokenHash {
			user := s.users[invitation.username]
			return invitation.username, user.CredentialEpoch, nil
		}
	}
	return "", 0, accounts.ErrInvitationUnknown
}

// Redeem mirrors the guarded activation: the invitation state is checked and
// the pinned credential epoch must still match the account's.
func (s *stubAccounts) Redeem(_ context.Context, tokenHash string, checkedCredentialEpoch int64) (accounts.Account, error) {
	for key, invitation := range s.invitations {
		if invitation.tokenHash != tokenHash {
			continue
		}
		switch {
		case invitation.redeemed:
			return accounts.Account{}, accounts.ErrInvitationRedeemed
		case invitation.revoked:
			return accounts.Account{}, accounts.ErrInvitationRevoked
		}
		user := s.users[invitation.username]
		if user.Status != "pending" {
			return accounts.Account{}, accounts.ErrNotPending
		}
		if user.CredentialEpoch != checkedCredentialEpoch {
			return accounts.Account{}, accounts.ErrCredentialRotated
		}
		user.Status = "active"
		user.ActivatedAt = pgtype.Timestamptz{Time: time.Now(), Valid: true}
		s.users[invitation.username] = user
		invitation.redeemed = true
		s.invitations[key] = invitation
		return accountOf(user), nil
	}
	return accounts.Account{}, accounts.ErrInvitationUnknown
}

func (s *stubAccounts) withUser(id string, mutate func(db.User) (accounts.Account, error)) (accounts.Account, error) {
	for _, user := range s.users {
		if user.ID == id {
			return mutate(user)
		}
	}
	return accounts.Account{}, accounts.ErrNotFound
}

type stubChecker struct {
	ok  bool
	err error
	// password, when set, pins the only accepted password so rejection paths
	// are exercisable alongside acceptance.
	password string
}

func (c *stubChecker) CheckCredentials(_ context.Context, _, password string) (bool, error) {
	if c.password != "" {
		return password == c.password, nil
	}
	return c.ok, c.err
}

// handlerForTests wires a handler against fakes. The admin-boundary fake
// defaults to the fixture accounts and can be overridden for lifecycle tests.
func handlerForTests(t *testing.T, store SessionStore, checker CredentialChecker, limiter *ratelimit.Limiter, adminStores ...*stubAccounts) *Handler {
	t.Helper()
	nav, err := navidrome.NewClient("http://127.0.0.1:1", "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	cfg := testConfig()
	cfg.CookieName = "tanzin_session"
	cfg.CookieSecure = false
	cfg.AllowedOrigins = []string{"http://localhost:18080"}
	defaultAdmins := newStubAccounts(fixtureUsers(), nil)
	var admin AccountStore = defaultAdmins
	if len(adminStores) > 0 {
		admin = adminStores[0]
	}
	h := &Handler{
		cfg:           cfg,
		store:         store,
		admin:         admin,
		nav:           nav,
		checker:       checker,
		limiter:       limiter,
		redeemLimiter: ratelimit.New(1000, time.Minute),
		inviteLimiter: ratelimit.New(1000, time.Minute),
		media:         newMediaProxy(nav, cfg, testLogger()),
		logger:        testLogger(),
	}
	return h
}

// Fixed account identifiers for the fakes. Real UUID shape keeps the handler
// identifier parsing honest.
var (
	fixtureAdminID = uuid.MustParse("55555555-5555-5555-5555-555555555555")
	fixtureAliceID = uuid.MustParse("11111111-1111-1111-1111-111111111111")
	fixtureBobID   = uuid.MustParse("22222222-2222-2222-2222-222222222222")
	fixtureCarolID = uuid.MustParse("33333333-3333-3333-3333-333333333333")
	fixtureDaveID  = uuid.MustParse("44444444-4444-4444-4444-444444444444")
)

func fixtureUsers() map[string]db.User {
	activated := pgtype.Timestamptz{Time: time.Now(), Valid: true}
	return map[string]db.User{
		"admin": {ID: fixtureAdminID.String(), NavidromeUsername: "admin", DisplayName: "Tanzin Admin", Role: "admin", Status: "active", CredentialEpoch: 1, ActivatedAt: activated},
		"alice": {ID: fixtureAliceID.String(), NavidromeUsername: "alice", DisplayName: "Alice", Role: "listener", Status: "active", CredentialEpoch: 1, ActivatedAt: activated},
		"bob":   {ID: fixtureBobID.String(), NavidromeUsername: "bob", DisplayName: "Bob", Role: "listener", Status: "active", CredentialEpoch: 1, ActivatedAt: activated},
		"carol": {ID: fixtureCarolID.String(), NavidromeUsername: "carol", DisplayName: "Carol", Role: "listener", Status: "disabled", CredentialEpoch: 1, ActivatedAt: activated},
		"dave":  {ID: fixtureDaveID.String(), NavidromeUsername: "dave", DisplayName: "Dave", Role: "listener", Status: "pending", CredentialEpoch: 0},
	}
}

func loginRequest(t *testing.T, username, password string, origin string) *http.Request {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"username": username, "password": password})
	r := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(payload))
	r.Header.Set("Content-Type", "application/json")
	if origin == "" {
		origin = allowedTestOrigin
	}
	r.Header.Set("Origin", origin)
	return r
}

const allowedTestOrigin = "http://localhost:18080"

func do(h *Handler, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	switch {
	case strings.HasSuffix(r.URL.Path, "/auth/login"):
		h.Login(rec, r)
	case strings.HasSuffix(r.URL.Path, "/auth/logout"):
		h.Logout(rec, r)
	case strings.HasSuffix(r.URL.Path, "/me"):
		h.GetMe(rec, r)
	default:
		h.GetMe(rec, r)
	}
	return rec
}

func TestLoginFailureIsUniform(t *testing.T) {
	checker := &stubChecker{ok: false}
	store := newStubStore(fixtureUsers())
	h := handlerForTests(t, store, checker, ratelimit.New(1000, time.Minute))

	bodies := map[string]string{}
	for name, req := range map[string]*http.Request{
		"wrongPassword": loginRequest(t, "alice", "wrong", ""),
		"unknownUser":   loginRequest(t, "dave", "whatever", ""),
		"unapproved":    loginRequest(t, "carol", "tanzin-carol-local", ""),
	} {
		rec := do(h, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: expected 401, got %d", name, rec.Code)
		}
		bodies[name] = rec.Body.String()
	}
	if bodies["wrongPassword"] != bodies["unknownUser"] || bodies["unknownUser"] != bodies["unapproved"] {
		t.Fatalf("authentication failures differ:\n%s\n%s\n%s",
			bodies["wrongPassword"], bodies["unknownUser"], bodies["unapproved"])
	}
	if !strings.Contains(bodies["unknownUser"], "Invalid credentials or unapproved account.") {
		t.Fatalf("unexpected failure detail: %s", bodies["unknownUser"])
	}
}

func TestLoginEngineFaultIsDistinct(t *testing.T) {
	checker := &stubChecker{err: errors.New("engine down")}
	store := newStubStore(fixtureUsers())
	h := handlerForTests(t, store, checker, ratelimit.New(1000, time.Minute))

	rec := do(h, loginRequest(t, "alice", "pw", ""))
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 when the engine is unreachable, got %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "Invalid credentials") {
		t.Fatal("engine faults must not be reported as credential failures")
	}
}

func TestLoginSuccessSetsCookieFlagsAndUser(t *testing.T) {
	checker := &stubChecker{ok: true}
	store := newStubStore(fixtureUsers())
	h := handlerForTests(t, store, checker, ratelimit.New(1000, time.Minute))

	rec := do(h, loginRequest(t, "alice", "pw", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	cookies := rec.Result().Cookies()
	found := false
	for _, cookie := range cookies {
		if cookie.Name != "tanzin_session" {
			continue
		}
		found = true
		if !cookie.HttpOnly {
			t.Fatal("session cookie must be HttpOnly")
		}
		if cookie.Secure {
			t.Fatal("session cookie must not be Secure in local HTTP config")
		}
		if cookie.SameSite != http.SameSiteLaxMode {
			t.Fatalf("session cookie must be SameSite=Lax, got %v", cookie.SameSite)
		}
		if cookie.Path != "/" {
			t.Fatalf("session cookie Path must be /, got %q", cookie.Path)
		}
	}
	if !found {
		t.Fatal("session cookie missing")
	}
	var payload struct {
		User struct {
			ID       string `json:"id"`
			Username string `json:"username"`
			Role     string `json:"role"`
		} `json:"user"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &payload)
	if payload.User.Username != "alice" || payload.User.Role != "listener" {
		t.Fatalf("unexpected user payload: %+v", payload.User)
	}
}

func TestLogoutRequiresSessionAndOrigin(t *testing.T) {
	checker := &stubChecker{ok: true}
	store := newStubStore(fixtureUsers())
	h := handlerForTests(t, store, checker, ratelimit.New(1000, time.Minute))

	login := do(h, loginRequest(t, "alice", "pw", ""))
	cookie := login.Result().Cookies()[0]

	// Missing Origin is rejected before session handling.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", nil)
	rec := do(h, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("logout without Origin must fail 403, got %d", rec.Code)
	}

	// Cross-site Origin is rejected.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", nil)
	req.Header.Set("Origin", "http://evil.example")
	rec = do(h, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("logout from foreign origin must fail 403, got %d", rec.Code)
	}

	// Allowed origin with a valid session succeeds and revokes.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", nil)
	req.Header.Set("Origin", "http://localhost:18080")
	req.AddCookie(cookie)
	rec = do(h, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", rec.Code)
	}

	// Replaying the revoked cookie fails.
	req = httptest.NewRequest(http.MethodGet, "/api/v1/me", nil)
	req.AddCookie(cookie)
	rec = do(h, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked session must fail 401, got %d", rec.Code)
	}
}

func TestLoginRateLimitReturns429(t *testing.T) {
	store := newStubStore(fixtureUsers())
	h := handlerForTests(t, store, &stubChecker{ok: false}, ratelimit.New(3, time.Minute))

	for i := 0; i < 3; i++ {
		rec := do(h, loginRequest(t, "alice", "wrong", allowedTestOrigin))
		if rec.Code == http.StatusTooManyRequests {
			t.Fatalf("attempt %d unexpectedly rate limited", i+1)
		}
	}
	rec := do(h, loginRequest(t, "alice", "wrong", allowedTestOrigin))
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after limit, got %d", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("429 must carry Retry-After")
	}
}

// Login fails closed for unapproved origins and non-JSON media types, and no
// session cookie is issued in either case.
func TestLoginRejectsForeignOriginAndWrongMediaType(t *testing.T) {
	checker := &stubChecker{ok: true}
	store := newStubStore(fixtureUsers())
	h := handlerForTests(t, store, checker, ratelimit.New(1000, time.Minute))

	// Foreign origin.
	rec := do(h, loginRequest(t, "alice", "pw", "http://evil.example"))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("foreign origin must fail 403, got %d", rec.Code)
	}
	if len(rec.Result().Cookies()) > 0 {
		t.Fatal("no session cookie may be issued for a rejected origin")
	}

	// Missing origin header.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader([]byte(`{"username":"alice","password":"pw"}`)))
	req.Header.Set("Content-Type", "application/json")
	rec = do(h, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing origin must fail 403, got %d", rec.Code)
	}
	if len(rec.Result().Cookies()) > 0 {
		t.Fatal("no session cookie may be issued without an origin")
	}

	// JSON declared as text/plain.
	payload := bytes.NewReader([]byte(`{"username":"alice","password":"pw"}`))
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", payload)
	req.Header.Set("Content-Type", "text/plain")
	req.Header.Set("Origin", allowedTestOrigin)
	rec = do(h, req)
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("non-JSON media type must fail 415, got %d", rec.Code)
	}
	if len(rec.Result().Cookies()) > 0 {
		t.Fatal("no session cookie may be issued for a rejected media type")
	}

	// JSON with parameters (charset) is still accepted.
	payload = bytes.NewReader([]byte(`{"username":"alice","password":"pw"}`))
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", payload)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("Origin", allowedTestOrigin)
	rec = do(h, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("json with parameters must be accepted, got %d (%s)", rec.Code, rec.Body.String())
	}
}

func TestMeRequiresSession(t *testing.T) {
	h := handlerForTests(t, newStubStore(fixtureUsers()), &stubChecker{ok: false}, ratelimit.New(1000, time.Minute))
	rec := do(h, httptest.NewRequest(http.MethodGet, "/api/v1/me", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without cookie, got %d", rec.Code)
	}
}

func TestMiddlewareClientAddrTrustsOnlyConfiguredProxies(t *testing.T) {
	prefix := netip.MustParsePrefix("172.28.0.0/24")
	mw := &httpx.Middleware{TrustedProxyCIDRs: []netip.Prefix{prefix}}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "172.28.0.5:40000"
	req.Header.Set("X-Forwarded-For", "203.0.113.7")
	if got := mw.ClientAddr(req); got != "203.0.113.7" {
		t.Fatalf("expected forwarded client from trusted proxy, got %q", got)
	}

	req = httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "192.168.65.1:40000"
	req.Header.Set("X-Forwarded-For", "203.0.113.7")
	if got := mw.ClientAddr(req); got != "192.168.65.1" {
		t.Fatalf("expected remote address from untrusted proxy, got %q", got)
	}
}
