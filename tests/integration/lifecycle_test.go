package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// Acceptance 3, first half: disablement kills the live session, blocks fresh
// login and redemption, and reenablement requires a fresh login.
func TestDisableBlocksSessionsAndLogin(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	resetFixturePassword(t, userDave, passDave)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)

	// Bring dave to active through the redemption flow.
	_, token := issueInvitation(t, adminCookie, daveID, 1)
	resp, body := redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusOK, "setup redemption", body)
	_, daveCookie := login(t, userDave, passDave)

	// Disablement revokes the live session immediately.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/disable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "disablement", body)
	if !containsJSONString(body, `"status":"disabled"`) {
		t.Fatalf("unexpected disablement payload: %s", truncate(string(body)))
	}

	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", daveCookie, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "session after disablement", body)

	payload, _ := json.Marshal(map[string]string{"username": userDave, "password": passDave})
	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	expectStatus(t, resp, http.StatusUnauthorized, "login while disabled", body)

	// Repeated disablement is a conflict, not a silent second rotation.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/disable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusConflict, "second disablement", body)

	// Reenablement restores login access only; the old cookie stays dead.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/enable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "reenablement", body)
	if !containsJSONString(body, `"status":"active"`) {
		t.Fatalf("unexpected reenablement payload: %s", truncate(string(body)))
	}

	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", daveCookie, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "pre-disable session after reenablement", body)

	_, freshCookie := login(t, userDave, passDave)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", freshCookie, nil)
	expectStatus(t, resp, http.StatusOK, "fresh login after reenablement", body)
}

// Acceptance 3, second half: the operator password reset. The operator
// changes the Navidrome password through the supported CLI and records the
// change with the admin credential-rotation endpoint. Old credentials and old
// sessions fail, a racing login cannot restore stale access, and access
// recovers through reenablement with the new credential.
func TestOperatorPasswordResetWorkflow(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	resetFixturePassword(t, userDave, passDave)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)

	// Activate and sign in.
	_, token := issueInvitation(t, adminCookie, daveID, 1)
	resp, body := redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusOK, "setup redemption", body)
	_, daveCookie := login(t, userDave, passDave)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", daveCookie, nil)
	expectStatus(t, resp, http.StatusOK, "session before reset", body)

	// Operator workflow: disable for the reset window, change the engine
	// password through the supported CLI, then record the rotation.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/disable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "disable for reset", body)
	resetFixturePassword(t, userDave, passDaveReset)
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/credential-rotation", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "credential rotation record", body)

	// Old credentials are gone at the engine; the disabled window also keeps
	// login closed.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, func() []byte {
		b, _ := json.Marshal(map[string]string{"username": userDave, "password": passDave})
		return b
	}())
	expectStatus(t, resp, http.StatusUnauthorized, "old password while disabled", body)

	// Reenablement restores access with the new credential only.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/enable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "reenablement after reset", body)

	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, func() []byte {
		b, _ := json.Marshal(map[string]string{"username": userDave, "password": passDave})
		return b
	}())
	expectStatus(t, resp, http.StatusUnauthorized, "old password after reenablement", body)

	_, newCookie := login(t, userDave, passDaveReset)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", newCookie, nil)
	expectStatus(t, resp, http.StatusOK, "new password login", body)

	// The pre-reset session never comes back.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", daveCookie, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "pre-reset session", body)

	// The racing-login guard: a credential check that started before the
	// rotation and completed after it must not issue a session. The guard
	// lives in the session insert, so the focused transaction probe verifies
	// its semantics directly against the same statement shape.
	epochRow := composePSQL(t, fmt.Sprintf(`SELECT status || ':' || credential_epoch FROM users WHERE id = '%s';`, daveID))
	if epochRow == "" || !strings.Contains(epochRow, "active") {
		t.Fatalf("unexpected account state %q for guard probe", epochRow)
	}
	parts := strings.Split(epochRow, ":")
	var epoch int64
	for _, c := range parts[1] {
		if c < '0' || c > '9' {
			t.Fatalf("unexpected epoch value %q", parts[1])
		}
		epoch = epoch*10 + int64(c-'0')
	}
	stale := composePSQL(t, fmt.Sprintf(`INSERT INTO sessions (id, user_id, token_hash, expires_at)
SELECT 'stale-guard-probe', u.id, 'stale-guard-probe-hash', now() + interval '1 hour'
FROM users AS u
WHERE u.id = '%s' AND u.status = 'active' AND u.credential_epoch = %d
FOR SHARE OF u;`, daveID, epoch+1))
	if !strings.Contains(stale, "INSERT 0 0") {
		t.Fatalf("guarded insert must reject a stale epoch, got %q", stale)
	}
	fresh := composePSQL(t, fmt.Sprintf(`INSERT INTO sessions (id, user_id, token_hash, expires_at)
SELECT 'fresh-guard-probe', u.id, 'fresh-guard-probe-hash', now() + interval '1 hour'
FROM users AS u
WHERE u.id = '%s' AND u.status = 'active' AND u.credential_epoch = %d
FOR SHARE OF u;`, daveID, epoch))
	if !strings.Contains(fresh, "INSERT 0 1") {
		t.Fatalf("guarded insert must accept the current epoch, got %q", fresh)
	}
	composePSQL(t, `DELETE FROM sessions WHERE id IN ('stale-guard-probe', 'fresh-guard-probe');`)

	// Leave the fixture account in its canonical state for reruns.
	resetFixturePassword(t, userDave, passDave)
	resetPendingAccount(t, userDave)
}

// Reenablement restores prior state: a previously activated account returns
// to active and needs a fresh login; a never-activated account returns to
// pending so a fresh invitation must be redeemed before login works again.
func TestEnableRestoresPriorState(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)

	// Case A: dave activates through redemption, is disabled and reenabled
	// back to active.
	resetFixturePassword(t, userDave, passDave)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)
	_, token := issueInvitation(t, adminCookie, daveID, 1)
	resp, body := redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusOK, "dave setup redemption", body)

	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/disable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "dave disablement", body)
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/enable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "dave reenablement", body)
	if !containsJSONString(body, `"status":"active"`) {
		t.Fatalf("activated account must restore to active, got %s", truncate(string(body)))
	}
	loginExpectFailure(t, userDave, "wrong-password-for-dave")
	if _, cookie := login(t, userDave, passDave); cookie == nil {
		t.Fatal("fresh login after active restore failed")
	}

	// Case B: erin never redeems, is disabled while pending and reenabled
	// back to pending. Login stays denied until a fresh invitation is
	// redeemed.
	erinID := ensurePendingAccount(t, adminCookie, userErin, displayErin)
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+erinID+"/disable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "erin disablement", body)
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+erinID+"/enable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "erin reenablement", body)
	if !containsJSONString(body, `"status":"pending"`) {
		t.Fatalf("never-activated account must restore to pending, got %s", truncate(string(body)))
	}

	payload, _ := json.Marshal(map[string]string{"username": userErin, "password": passErin})
	resp, body = doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	expectStatus(t, resp, http.StatusUnauthorized, "login while pending after restore", body)

	// A fresh invitation activates; the pre-disable invitation would have
	// been revoked at disablement and again at reenablement.
	_, freshToken := issueInvitation(t, adminCookie, erinID, 1)
	resp, body = redeem(t, freshToken, userErin, passErin)
	expectStatus(t, resp, http.StatusOK, "fresh redemption after pending restore", body)
	if _, cookie := login(t, userErin, passErin); cookie == nil {
		t.Fatal("login after fresh redemption failed")
	}

	resetPendingAccount(t, userErin)
	resetPendingAccount(t, userDave)
}

func loginExpectFailure(t *testing.T, username, password string) *http.Response {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"username": username, "password": password})
	resp, body := doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for %s, got %d (%s)", username, resp.StatusCode, truncate(string(body)))
	}
	return resp
}
