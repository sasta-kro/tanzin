package integration

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// Each approved listener resolves to its own identity, with roles intact.
func TestLoginAndPerUserIdentity(t *testing.T) {
	alice, aliceCookie := login(t, userAlice, passAlice)
	bob, _ := login(t, userBob, passBob)
	admin, _ := login(t, userAdmin, passAdmin)

	aliceUser := alice["user"].(map[string]any)
	bobUser := bob["user"].(map[string]any)
	adminUser := admin["user"].(map[string]any)

	if aliceUser["username"] != userAlice || aliceUser["role"] != "listener" {
		t.Fatalf("unexpected alice identity: %+v", aliceUser)
	}
	if bobUser["username"] != userBob || bobUser["role"] != "listener" {
		t.Fatalf("unexpected bob identity: %+v", bobUser)
	}
	if adminUser["username"] != userAdmin || adminUser["role"] != "admin" {
		t.Fatalf("unexpected admin identity: %+v", adminUser)
	}
	if aliceUser["id"] == bobUser["id"] {
		t.Fatal("distinct accounts must resolve to distinct identities")
	}

	resp, body := authedRequest(t, http.MethodGet, "/api/v1/me", aliceCookie, nil)
	expectStatus(t, resp, http.StatusOK, "me as alice", body)
	var me map[string]any
	_ = json.Unmarshal(body, &me)
	if me["username"] != userAlice {
		t.Fatalf("me as alice returned %s", truncate(string(body)))
	}

	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", mustCookie(t, userBob, passBob), nil)
	expectStatus(t, resp, http.StatusOK, "me as bob", body)
	_ = json.Unmarshal(body, &me)
	if me["username"] != userBob {
		t.Fatalf("me as bob returned %s", truncate(string(body)))
	}
}

func mustCookie(t *testing.T, username, password string) *http.Cookie {
	t.Helper()
	_, cookie := login(t, username, password)
	return cookie
}

func TestSessionCookieFlags(t *testing.T) {
	payload, _ := json.Marshal(map[string]string{"username": userAlice, "password": passAlice})
	resp, body := doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	expectStatus(t, resp, http.StatusOK, "login", body)

	var cookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == "tanzin_session" {
			cookie = c
		}
	}
	if cookie == nil {
		t.Fatalf("no session cookie in login response headers: %v", resp.Header)
	}
	if !cookie.HttpOnly {
		t.Fatal("session cookie must be HttpOnly")
	}
	if cookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("session cookie must be SameSite=Lax, got %v", cookie.SameSite)
	}
	if cookie.Path != "/" {
		t.Fatalf("session cookie Path must be /, got %q", cookie.Path)
	}
	if cookie.Secure {
		t.Fatal("Secure must be off for the local HTTP origin; production enables it via config")
	}
}

// Wrong credentials, unknown accounts and unapproved accounts must return the
// same common authentication failure.
func TestAuthenticationFailuresAreUniform(t *testing.T) {
	responses := map[string]problemBody{}
	for name, creds := range map[string][2]string{
		"wrongPassword": {userAlice, "definitely-wrong"},
		"unknownUser":   {"not-a-member", "whatever"},
		"unapproved":    {userCarol, passCarol},
	} {
		payload, _ := json.Marshal(map[string]string{"username": creds[0], "password": creds[1]})
		resp, body := doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
			"Content-Type": "application/json",
			"Origin":       allowedOrgn,
		}, payload)
		problem := readProblem(t, resp)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s: expected 401, got %d (%s)", name, resp.StatusCode, truncate(string(body)))
		}
		responses[name] = problem
	}
	a, _ := json.Marshal(responses["wrongPassword"])
	b, _ := json.Marshal(responses["unknownUser"])
	c, _ := json.Marshal(responses["unapproved"])
	// requestId differs per request; compare the failure-defining members.
	for _, p := range []problemBody{responses["unknownUser"], responses["unapproved"]} {
		if p.Title != responses["wrongPassword"].Title || p.Detail != responses["wrongPassword"].Detail || p.Status != responses["wrongPassword"].Status {
			t.Fatalf("authentication failures differ: %s / %s / %s", a, b, c)
		}
	}
	if !strings.Contains(responses["wrongPassword"].Detail, "Invalid credentials or unapproved account") {
		t.Fatalf("unexpected failure detail: %s", responses["wrongPassword"].Detail)
	}
}

// Login requires the configured origin and a JSON body, and never issues a
// session on a rejected request.
func TestLoginOriginAndMediaTypeEnforcement(t *testing.T) {
	payload, _ := json.Marshal(map[string]string{"username": userAlice, "password": passAlice})

	// Foreign origin.
	resp, body := doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       "http://evil.example",
	}, payload)
	expectStatus(t, resp, http.StatusForbidden, "login with foreign origin", body)
	if len(resp.Cookies()) != 0 {
		t.Fatal("no session cookie may be issued for a rejected origin")
	}

	// Missing origin.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
	}, payload)
	expectStatus(t, resp, http.StatusForbidden, "login without origin", body)
	if len(resp.Cookies()) != 0 {
		t.Fatal("no session cookie may be issued without an origin")
	}

	// Non-JSON media type.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "text/plain",
		"Origin":       allowedOrgn,
	}, payload)
	expectStatus(t, resp, http.StatusUnsupportedMediaType, "login with wrong media type", body)
	if len(resp.Cookies()) != 0 {
		t.Fatal("no session cookie may be issued for a rejected media type")
	}
	problem := readProblem(t, resp)
	if problem.Title != "Unsupported Media Type" {
		t.Fatalf("unexpected problem: %+v", problem)
	}

	// A same-origin login still succeeds.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	expectStatus(t, resp, http.StatusOK, "same-origin login", body)
}

func TestLogoutRevokesSession(t *testing.T) {
	_, cookie := login(t, userAlice, passAlice)

	resp, body := authedRequest(t, http.MethodPost, "/api/v1/auth/logout", cookie, map[string]string{
		"Origin": allowedOrgn,
	})
	expectStatus(t, resp, http.StatusNoContent, "logout", body)

	// Replay of the old session must fail.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", cookie, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "replay after logout", body)

	// Relogout with the old cookie fails as well.
	resp, body = authedRequest(t, http.MethodPost, "/api/v1/auth/logout", cookie, map[string]string{
		"Origin": allowedOrgn,
	})
	expectStatus(t, resp, http.StatusUnauthorized, "second logout", body)

	// A fresh login still works.
	_, fresh := login(t, userAlice, passAlice)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", fresh, nil)
	expectStatus(t, resp, http.StatusOK, "fresh session", body)
}

func TestLogoutOriginChecks(t *testing.T) {
	_, cookie := login(t, userBob, passBob)

	// Missing Origin header.
	resp, body := authedRequest(t, http.MethodPost, "/api/v1/auth/logout", cookie, nil)
	expectStatus(t, resp, http.StatusForbidden, "logout without origin", body)
	problem := readProblem(t, resp)
	if problem.Status != http.StatusForbidden {
		t.Fatalf("unexpected problem: %+v", problem)
	}

	// Foreign Origin header.
	resp, body = authedRequest(t, http.MethodPost, "/api/v1/auth/logout", cookie, map[string]string{
		"Origin": "http://evil.example",
	})
	expectStatus(t, resp, http.StatusForbidden, "logout with foreign origin", body)

	// Allowed Origin.
	resp, body = authedRequest(t, http.MethodPost, "/api/v1/auth/logout", cookie, map[string]string{
		"Origin": allowedOrgn,
	})
	expectStatus(t, resp, http.StatusNoContent, "logout with allowed origin", body)
}

// A forged identity header must not grant access and must not override the
// session-mapped identity.
func TestForgedIdentityHeaders(t *testing.T) {
	// Without a session, forged identity headers are worthless.
	resp, body := doRequest(t, http.MethodGet, "/api/v1/me", map[string]string{
		"Remote-User":      userAdmin,
		"X-Forwarded-User": userAdmin,
		"X-Tanzin-User":    userAdmin,
	}, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "forged headers without session", body)

	// With a session, the identity comes from the session, not the headers.
	_, bobCookie := login(t, userBob, passBob)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", bobCookie, map[string]string{
		"Remote-User":      userAdmin,
		"X-Forwarded-User": userAdmin,
		"X-Tanzin-User":    userAdmin,
	})
	expectStatus(t, resp, http.StatusOK, "me with forged headers", body)
	var me map[string]any
	_ = json.Unmarshal(body, &me)
	if me["username"] != userBob {
		t.Fatalf("forged identity headers changed the identity: %s", truncate(string(body)))
	}
}
