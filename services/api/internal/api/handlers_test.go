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

	"github.com/jackc/pgx/v5"

	"tanzin/api/gen/db"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/ratelimit"
)

type stubStore struct {
	users       map[string]db.User
	sessions    map[string]auth.Session
	revoked     map[string]bool
	lastRevoked string
}

func newStubStore(users map[string]db.User) *stubStore {
	return &stubStore{
		users:    users,
		sessions: map[string]auth.Session{},
		revoked:  map[string]bool{},
	}
}

func (s *stubStore) GetUserByNavidromeUsername(_ context.Context, username string) (db.User, error) {
	if user, ok := s.users[username]; ok {
		return user, nil
	}
	return db.User{}, pgx.ErrNoRows
}

func (s *stubStore) CreateSession(_ context.Context, userID string) (string, error) {
	token := "token-for-" + userID
	s.sessions[token] = auth.Session{SessionID: "sess-" + userID, UserID: userID}
	return token, nil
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

func (s *stubStore) Sweep(_ context.Context) {}

func (s *stubStore) TTL() time.Duration { return 30 * 24 * time.Hour }

type stubChecker struct {
	ok  bool
	err error
}

func (c *stubChecker) CheckCredentials(_ context.Context, _, _ string) (bool, error) {
	return c.ok, c.err
}

func handlerForTests(t *testing.T, store SessionStore, checker CredentialChecker, limiter *ratelimit.Limiter) *Handler {
	t.Helper()
	nav, err := navidrome.NewClient("http://127.0.0.1:1", "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	cfg := testConfig()
	cfg.CookieName = "tanzin_session"
	cfg.CookieSecure = false
	cfg.AllowedOrigins = []string{"http://localhost:18080"}
	h := &Handler{
		cfg:     cfg,
		store:   store,
		nav:     nav,
		checker: checker,
		limiter: limiter,
		media:   newMediaProxy(nav, cfg, testLogger()),
		logger:  testLogger(),
	}
	return h
}

func fixtureUsers() map[string]db.User {
	return map[string]db.User{
		"alice": {ID: "u1", NavidromeUsername: "alice", DisplayName: "Alice", Role: "listener", Status: "active"},
		"bob":   {ID: "u2", NavidromeUsername: "bob", DisplayName: "Bob", Role: "listener", Status: "active"},
		"carol": {ID: "u3", NavidromeUsername: "carol", DisplayName: "Carol", Role: "listener", Status: "disabled"},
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
