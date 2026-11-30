package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/accounts"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/ratelimit"
)

func mustUUID(t *testing.T, raw string) openapi_types.UUID {
	t.Helper()
	id, err := uuid.Parse(raw)
	if err != nil {
		t.Fatalf("test uuid %q: %v", raw, err)
	}
	return openapi_types.UUID(id)
}

func jsonRequest(t *testing.T, method, path string, payload string) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(payload))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", allowedTestOrigin)
	return r
}

func authedJSON(t *testing.T, method, path string, cookie *http.Cookie, payload string) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(payload))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", allowedTestOrigin)
	r.AddCookie(cookie)
	return r
}

func authedRequest(t *testing.T, method, path string, cookie *http.Cookie, origin string) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, path, nil)
	r.AddCookie(cookie)
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	return r
}

func cookieFor(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, cookie := range rec.Result().Cookies() {
		if cookie.Name == "tanzin_session" {
			return cookie
		}
	}
	return nil
}

// A listener cannot reach admin operations; the failure is uniform across
// admin routes and leaks nothing about the target resource.
func TestAdminRoutesRejectListeners(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	admins := newStubAccounts(users, store)
	h := handlerForTests(t, store, &stubChecker{ok: true}, ratelimit.New(1000, time.Minute), admins)

	login := do(h, loginRequest(t, "alice", "pw", ""))
	cookie := cookieFor(login)
	if cookie == nil {
		t.Fatal("no alice session")
	}

	inviteBody := `{"accountId":"u1"}`
	routes := []struct {
		name string
		call func(rec *httptest.ResponseRecorder, r *http.Request)
		make func() *http.Request
	}{
		{"listAccounts", func(rec *httptest.ResponseRecorder, r *http.Request) { h.ListAccounts(rec, r) },
			func() *http.Request {
				return authedRequest(t, http.MethodGet, "/api/v1/admin/accounts", cookie, allowedTestOrigin)
			}},
		{"createAccount", func(rec *httptest.ResponseRecorder, r *http.Request) { h.CreateAccount(rec, r) },
			func() *http.Request {
				return authedJSON(t, http.MethodPost, "/api/v1/admin/accounts", cookie, `{"username":"newuser","displayName":"New"}`)
			}},
		{"disableAccount", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.DisableAccount(rec, r, openapi_types.UUID(fixtureAliceID))
		},
			func() *http.Request {
				return authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/x/disable", cookie, allowedTestOrigin)
			}},
		{"enableAccount", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.EnableAccount(rec, r, openapi_types.UUID(fixtureAliceID))
		},
			func() *http.Request {
				return authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/x/enable", cookie, allowedTestOrigin)
			}},
		{"rotateCredential", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.RotateAccountCredential(rec, r, openapi_types.UUID(fixtureAliceID))
		},
			func() *http.Request {
				return authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/x/credential-rotation", cookie, allowedTestOrigin)
			}},
		{"listInvitations", func(rec *httptest.ResponseRecorder, r *http.Request) { h.ListInvitations(rec, r) },
			func() *http.Request {
				return authedRequest(t, http.MethodGet, "/api/v1/admin/invitations", cookie, allowedTestOrigin)
			}},
		{"issueInvitation", func(rec *httptest.ResponseRecorder, r *http.Request) { h.IssueInvitation(rec, r) },
			func() *http.Request {
				return authedJSON(t, http.MethodPost, "/api/v1/admin/invitations", cookie, inviteBody)
			}},
		{"revokeInvitation", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.RevokeInvitation(rec, r, mustUUID(t, "00000000-0000-0000-0000-000000000001"))
		},
			func() *http.Request {
				return authedRequest(t, http.MethodDelete, "/api/v1/admin/invitations/x", cookie, allowedTestOrigin)
			}},
		{"listAccountSessions", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.ListAccountSessions(rec, r, openapi_types.UUID(fixtureAliceID))
		},
			func() *http.Request {
				return authedRequest(t, http.MethodGet, "/api/v1/admin/accounts/x/sessions", cookie, allowedTestOrigin)
			}},
		{"revokeAccountSession", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.RevokeAccountSession(rec, r, openapi_types.UUID(fixtureAliceID), mustUUID(t, "00000000-0000-0000-0000-000000000002"))
		}, func() *http.Request {
			return authedRequest(t, http.MethodDelete, "/api/v1/admin/accounts/x/sessions/y", cookie, allowedTestOrigin)
		}},
	}
	for _, route := range routes {
		rec := httptest.NewRecorder()
		route.call(rec, route.make())
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: listener must be rejected with 403, got %d (%s)", route.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "Administrator role required.") {
			t.Fatalf("%s: unexpected rejection body: %s", route.name, rec.Body.String())
		}
	}
}

// The full admin lifecycle against the fake store: create pending account,
// issue invitation, wrong credential rejected without consuming, redeem,
// reuse rejected, disable kills the session and blocks login, reenable needs
// a fresh login.
func TestAccountLifecycleAgainstFakes(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	admins := newStubAccounts(users, store)
	h := handlerForTests(t, store, &stubChecker{password: "pw"}, ratelimit.New(1000, time.Minute), admins)

	adminLogin := do(h, loginRequest(t, "admin", "pw", ""))
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("admin login failed: %d (%s)", adminLogin.Code, adminLogin.Body.String())
	}
	adminCookie := cookieFor(adminLogin)

	// Create the pending account for a fresh engine identity.
	rec := httptest.NewRecorder()
	h.CreateAccount(rec, authedJSON(t, http.MethodPost, "/api/v1/admin/accounts", adminCookie, `{"username":"erin","displayName":"Erin"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create account: expected 201, got %d (%s)", rec.Code, rec.Body.String())
	}
	var created genapi.Account
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decoding account response: %v", err)
	}
	if created.Status != "pending" {
		t.Fatalf("new accounts must be pending, got %q", created.Status)
	}

	// Issue an invitation and keep the one-time token.
	rec = httptest.NewRecorder()
	h.IssueInvitation(rec, authedJSON(t, http.MethodPost, "/api/v1/admin/invitations", adminCookie,
		`{"accountId":"`+created.Id.String()+`","expiresInHours":2}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("issue invitation: expected 201, got %d (%s)", rec.Code, rec.Body.String())
	}
	var issued genapi.InvitationIssued
	if err := json.Unmarshal(rec.Body.Bytes(), &issued); err != nil {
		t.Fatalf("decoding invitation response: %v", err)
	}
	if issued.Token == "" {
		t.Fatal("invitation token missing from issuance response")
	}

	// Wrong request username: rejected without consuming the invitation.
	rec = httptest.NewRecorder()
	h.RedeemInvitation(rec, jsonRequest(t, http.MethodPost, "/api/v1/invitations/redeem",
		`{"token":"`+issued.Token+`","username":"someone-else","password":"pw"}`))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong username at redemption: expected 401, got %d (%s)", rec.Code, rec.Body.String())
	}

	// Correct username with a rejected credential: invitation stays open.
	rec = httptest.NewRecorder()
	h.RedeemInvitation(rec, jsonRequest(t, http.MethodPost, "/api/v1/invitations/redeem",
		`{"token":"`+issued.Token+`","username":"erin","password":"bad"}`))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password at redemption: expected 401, got %d (%s)", rec.Code, rec.Body.String())
	}
	if admins.invitations[issued.Token].redeemed {
		t.Fatal("a failed credential attempt must not consume the invitation")
	}

	// Successful redemption activates the pending account.
	rec = httptest.NewRecorder()
	h.RedeemInvitation(rec, jsonRequest(t, http.MethodPost, "/api/v1/invitations/redeem",
		`{"token":"`+issued.Token+`","username":"erin","password":"pw"}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("redemption: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if admins.users["erin"].Status != "active" {
		t.Fatal("redemption must activate the account")
	}

	// Reuse is rejected.
	rec = httptest.NewRecorder()
	h.RedeemInvitation(rec, jsonRequest(t, http.MethodPost, "/api/v1/invitations/redeem",
		`{"token":"`+issued.Token+`","username":"erin","password":"pw"}`))
	if rec.Code != http.StatusConflict {
		t.Fatalf("invitation reuse: expected 409, got %d (%s)", rec.Code, rec.Body.String())
	}

	// The activated account can log in.
	erinLogin := do(h, loginRequest(t, "erin", "pw", ""))
	if erinLogin.Code != http.StatusOK {
		t.Fatalf("login after redemption: expected 200, got %d (%s)", erinLogin.Code, erinLogin.Body.String())
	}
	erinCookie := cookieFor(erinLogin)
	erinID := openapi_types.UUID(uuid.MustParse(admins.users["erin"].ID))

	// Disablement kills the live session and blocks fresh logins.
	rec = httptest.NewRecorder()
	h.DisableAccount(rec, authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+erinID.String()+"/disable", adminCookie, allowedTestOrigin), erinID)
	if rec.Code != http.StatusOK {
		t.Fatalf("disable: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.GetMe(rec, authedRequest(t, http.MethodGet, "/api/v1/me", erinCookie, ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("disabled account session: expected 401, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.Login(rec, loginRequest(t, "erin", "pw", ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("disabled account login: expected 401, got %d", rec.Code)
	}

	// Reenablement restores login with a fresh session only.
	rec = httptest.NewRecorder()
	h.EnableAccount(rec, authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+erinID.String()+"/enable", adminCookie, allowedTestOrigin), erinID)
	if rec.Code != http.StatusOK {
		t.Fatalf("enable: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.GetMe(rec, authedRequest(t, http.MethodGet, "/api/v1/me", erinCookie, ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("pre-disable session must stay revoked after reenablement: got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.Login(rec, loginRequest(t, "erin", "pw", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("fresh login after reenablement: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
}

// A stale account state at session creation must fail like any other login
// rejection: no cookie, uniform 401.
func TestLoginWithStaleAccountStateIssuesNoSession(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	store.staleByUser["alice"] = true
	h := handlerForTests(t, store, &stubChecker{ok: true}, ratelimit.New(1000, time.Minute))

	rec := do(h, loginRequest(t, "alice", "pw", ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("stale state login: expected 401, got %d (%s)", rec.Code, rec.Body.String())
	}
	if len(rec.Result().Cookies()) != 0 {
		t.Fatal("no session cookie may be issued when the account state is stale")
	}
	if !strings.Contains(rec.Body.String(), "Invalid credentials or unapproved account.") {
		t.Fatalf("unexpected failure body: %s", rec.Body.String())
	}
}

// Self-service session management: listing shows own sessions only and
// revoking a foreign session identifier fails like an unknown one.
func TestSelfSessionManagementIsolation(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	h := handlerForTests(t, store, &stubChecker{ok: true}, ratelimit.New(1000, time.Minute))

	aliceLogin := do(h, loginRequest(t, "alice", "pw", ""))
	aliceCookie := cookieFor(aliceLogin)
	bobLogin := do(h, loginRequest(t, "bob", "pw", ""))
	bobCookie := cookieFor(bobLogin)

	rec := httptest.NewRecorder()
	h.ListMySessions(rec, authedRequest(t, http.MethodGet, "/api/v1/me/sessions", aliceCookie, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("own session listing: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), fixtureAliceID.String()) {
		t.Fatalf("own session id missing from listing: %s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), fixtureBobID.String()) {
		t.Fatal("foreign session ids must not appear in the listing")
	}

	// Alice revokes a bob session identifier: 404 and bob stays active.
	rec = httptest.NewRecorder()
	h.RevokeMySession(rec, authedRequest(t, http.MethodDelete, "/api/v1/me/sessions/00000000-0000-0000-0000-000000000002", aliceCookie, allowedTestOrigin),
		mustUUID(t, "00000000-0000-0000-0000-000000000002"))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("foreign session revocation: expected 404, got %d (%s)", rec.Code, rec.Body.String())
	}
	if store.revoked[fixtureBobID.String()] {
		t.Fatal("a foreign session must not be revocable through the self endpoint")
	}

	// Bob's session still resolves.
	rec = httptest.NewRecorder()
	h.GetMe(rec, authedRequest(t, http.MethodGet, "/api/v1/me", bobCookie, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("bob session damaged by foreign revocation attempt: got %d", rec.Code)
	}

	// Own session revocation without Origin fails closed like logout.
	rec = httptest.NewRecorder()
	h.RevokeMySession(rec, authedRequest(t, http.MethodDelete, "/api/v1/me/sessions/sess-u1", aliceCookie, ""),
		mustUUID(t, "00000000-0000-0000-0000-000000000001"))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("own session revocation without Origin: expected 403, got %d", rec.Code)
	}
}

// Credential rotation through the admin endpoint revokes live sessions and
// closes racing logins via the stale-state path.
func TestCredentialRotationRevokesAndBlocks(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	admins := newStubAccounts(users, store)
	h := handlerForTests(t, store, &stubChecker{ok: true}, ratelimit.New(1000, time.Minute), admins)

	adminCookie := cookieFor(do(h, loginRequest(t, "admin", "pw", "")))
	aliceCookie := cookieFor(do(h, loginRequest(t, "alice", "pw", "")))

	aliceID := openapi_types.UUID(fixtureAliceID)
	rec := httptest.NewRecorder()
	h.RotateAccountCredential(rec, authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+aliceID.String()+"/credential-rotation", adminCookie, allowedTestOrigin), aliceID)
	if rec.Code != http.StatusOK {
		t.Fatalf("credential rotation: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}

	// The live session died.
	rec = httptest.NewRecorder()
	h.GetMe(rec, authedRequest(t, http.MethodGet, "/api/v1/me", aliceCookie, ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("rotation must revoke live sessions, got %d", rec.Code)
	}

	// A login whose credential check raced the rotation is rejected: the
	// store reports stale state and no cookie is issued.
	store.sessions = map[string]auth.Session{}
	store.staleByUser["alice"] = true
	rec = httptest.NewRecorder()
	h.Login(rec, loginRequest(t, "alice", "pw", ""))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("racing login after rotation: expected 401, got %d", rec.Code)
	}
	if len(rec.Result().Cookies()) != 0 {
		t.Fatal("racing login must not receive a session cookie")
	}
}

// A redemption whose pinned credential epoch no longer matches the account
// must not activate the invite: the sentinel maps to a fixed 409, the
// invitation stays open, and a retry pinned to the current epoch succeeds.
func TestRedemptionAfterRotationIsRefusedThenRecovers(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	admins := newStubAccounts(users, store)
	h := handlerForTests(t, store, &stubChecker{password: "pw"}, ratelimit.New(1000, time.Minute), admins)

	adminCookie := cookieFor(do(h, loginRequest(t, "admin", "pw", "")))
	daveID := openapi_types.UUID(fixtureDaveID)

	_, token := adminsIssueForTest(t, h, adminCookie, daveID.String())

	// Rotation between the pinned credential check and the activation moves
	// the epoch, so the pinned epoch no longer matches.
	rec := httptest.NewRecorder()
	h.RotateAccountCredential(rec, authedRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID.String()+"/credential-rotation", adminCookie, allowedTestOrigin), daveID)
	if rec.Code != http.StatusOK {
		t.Fatalf("rotation: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	staleEpoch := admins.users["dave"].CredentialEpoch - 1

	stale, err := admins.Redeem(context.Background(), auth.TokenHash(token), staleEpoch)
	if !errors.Is(err, accounts.ErrCredentialRotated) {
		t.Fatalf("stale-epoch redemption must be refused as rotated, got %v", err)
	}
	_ = stale
	if admins.invitations[token].redeemed {
		t.Fatal("a rotated-credential redemption must not consume the invitation")
	}
	if admins.users["dave"].Status != "pending" {
		t.Fatalf("account must stay pending, got %s", admins.users["dave"].Status)
	}

	// The refused sentinel renders as a fixed conflict problem.
	rec = httptest.NewRecorder()
	h.mapStoreProblem(rec, httptest.NewRequest(http.MethodPost, "/api/v1/invitations/redeem", nil), accounts.ErrCredentialRotated, "Invitation not found.")
	if rec.Code != http.StatusConflict {
		t.Fatalf("rotated sentinel must map to 409, got %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "Account credential changed after verification.") {
		t.Fatalf("unexpected rotated detail: %s", rec.Body.String())
	}

	// A retry pinned to the current epoch: with the engine credential still
	// valid, activation succeeds.
	if _, err := admins.Redeem(context.Background(), auth.TokenHash(token), admins.users["dave"].CredentialEpoch); err != nil {
		t.Fatalf("retry redemption after rotation: %v", err)
	}
	if admins.users["dave"].Status != "active" {
		t.Fatalf("retry must activate the account, got %s", admins.users["dave"].Status)
	}
}

// Logins resolve case-folded like the engine, while the bound spelling stays
// canonical in the identity and the credential check.
func TestLoginResolvesCaseFoldedUsername(t *testing.T) {
	users := fixtureUsers()
	store := newStubStore(users)
	h := handlerForTests(t, store, &stubChecker{password: "pw"}, ratelimit.New(1000, time.Minute))

	rec := do(h, loginRequest(t, "ALICE", "pw", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("case-folded login: expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	var payload struct {
		User struct {
			Username string `json:"username"`
		} `json:"user"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decoding login response: %v", err)
	}
	if payload.User.Username != "alice" {
		t.Fatalf("identity must carry the bound spelling, got %q", payload.User.Username)
	}
}

func adminsIssueForTest(t *testing.T, h *Handler, adminCookie *http.Cookie, accountID string) (string, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	h.IssueInvitation(rec, authedJSON(t, http.MethodPost, "/api/v1/admin/invitations", adminCookie, `{"accountId":"`+accountID+`"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("issue invitation: expected 201, got %d (%s)", rec.Code, rec.Body.String())
	}
	var issued genapi.InvitationIssued
	if err := json.Unmarshal(rec.Body.Bytes(), &issued); err != nil {
		t.Fatalf("decoding invitation response: %v", err)
	}
	return issued.Id.String(), issued.Token
}
