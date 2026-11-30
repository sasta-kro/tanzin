package integration

import (
	"encoding/json"
	"net/http"
	"testing"
)

type sessionEntry struct {
	ID        string `json:"id"`
	CreatedAt string `json:"createdAt"`
	ExpiresAt string `json:"expiresAt"`
}

func listSessions(t *testing.T, cookie *http.Cookie, path string) []sessionEntry {
	t.Helper()
	resp, body := authedRequest(t, http.MethodGet, path, cookie, nil)
	expectStatus(t, resp, http.StatusOK, "session listing "+path, body)
	var list struct {
		Sessions []sessionEntry `json:"sessions"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("decoding session listing: %v", err)
	}
	return list.Sessions
}

func revokeSession(t *testing.T, cookie *http.Cookie, method, path string) (*http.Response, []byte) {
	t.Helper()
	return doRequest(t, method, path, map[string]string{
		"Cookie": cookie.Name + "=" + cookie.Value,
		"Origin": allowedOrgn,
	}, nil)
}

// An account holder sees and revokes only their own sessions. The listing is
// ordered newest first, so the newest entry belongs to the last-issued cookie.
func TestSelfSessionListingAndRevocation(t *testing.T) {
	_, aliceFirst := login(t, userAlice, passAlice)
	_, aliceSecond := login(t, userAlice, passAlice)

	entries := listSessions(t, aliceFirst, "/api/v1/me/sessions")
	if len(entries) < 2 {
		t.Fatalf("expected multiple alice sessions in the listing, got %d", len(entries))
	}
	for _, entry := range entries {
		if entry.ID == "" || entry.CreatedAt == "" || entry.ExpiresAt == "" {
			t.Fatalf("incomplete session entry: %+v", entry)
		}
	}
	newest := entries[0].ID

	// Revoke the newest session using an older one.
	resp, body := revokeSession(t, aliceFirst, http.MethodDelete, "/api/v1/me/sessions/"+newest)
	expectStatus(t, resp, http.StatusNoContent, "own session revocation", body)

	// The revoked cookie is dead; the older one keeps working.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", aliceSecond, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "revoked session replay", body)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", aliceFirst, nil)
	expectStatus(t, resp, http.StatusOK, "surviving session", body)

	// Revoking the same identifier again fails like an unknown one.
	resp, body = revokeSession(t, aliceFirst, http.MethodDelete, "/api/v1/me/sessions/"+newest)
	expectStatus(t, resp, http.StatusNotFound, "already revoked session", body)

	// Revocation without the configured Origin fails closed.
	resp, body = doRequest(t, http.MethodDelete, "/api/v1/me/sessions/"+newest, map[string]string{
		"Cookie": aliceFirst.Name + "=" + aliceFirst.Value,
	}, nil)
	expectStatus(t, resp, http.StatusForbidden, "own session revocation without origin", body)
}

// A listener cannot revoke another account's session through the self route:
// foreign identifiers fail like unknown ones and the foreign session survives.
func TestForeignSessionRevocationFails(t *testing.T) {
	_, aliceCookie := login(t, userAlice, passAlice)
	_, bobCookie := login(t, userBob, passBob)

	bobSessions := listSessions(t, bobCookie, "/api/v1/me/sessions")
	if len(bobSessions) == 0 {
		t.Fatal("bob session missing for the isolation check")
	}
	bobSessionID := bobSessions[0].ID

	resp, body := doRequest(t, http.MethodDelete, "/api/v1/me/sessions/"+bobSessionID, map[string]string{
		"Cookie": aliceCookie.Name + "=" + aliceCookie.Value,
		"Origin": allowedOrgn,
	}, nil)
	expectStatus(t, resp, http.StatusNotFound, "foreign session revocation", body)
	problem := readProblem(t, resp)
	if problem.Detail != "Session not found." {
		t.Fatalf("foreign revocation must look unknown, got %+v", problem)
	}

	// Bob's session is untouched.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", bobCookie, nil)
	expectStatus(t, resp, http.StatusOK, "bob session after foreign attempt", body)
}

// Admin session management covers another account's sessions, including
// revocation, and stays inside the admin boundary.
func TestAdminSessionManagement(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)

	// A pending account has no sessions: it cannot sign in.
	if entries := listSessions(t, adminCookie, "/api/v1/admin/accounts/"+daveID+"/sessions"); len(entries) != 0 {
		t.Fatalf("pending account must have no sessions, got %d", len(entries))
	}

	// Activate dave and open a session.
	_, token := issueInvitation(t, adminCookie, daveID, 1)
	resp, body := redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusOK, "setup redemption", body)
	_, daveCookie := login(t, userDave, passDave)

	entries := listSessions(t, adminCookie, "/api/v1/admin/accounts/"+daveID+"/sessions")
	if len(entries) != 1 {
		t.Fatalf("expected exactly one dave session, got %d", len(entries))
	}

	// The admin revokes it; dave's session dies.
	resp, body = revokeSession(t, adminCookie, http.MethodDelete, "/api/v1/admin/accounts/"+daveID+"/sessions/"+entries[0].ID)
	expectStatus(t, resp, http.StatusNoContent, "admin session revocation", body)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", daveCookie, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "revoked dave session", body)

	// Unknown identifiers under a known account fail uniformly.
	resp, body = revokeSession(t, adminCookie, http.MethodDelete, "/api/v1/admin/accounts/"+daveID+"/sessions/99999999-9999-9999-9999-999999999999")
	expectStatus(t, resp, http.StatusNotFound, "unknown session under known account", body)

	// Unknown accounts fail the same way.
	resp, body = revokeSession(t, adminCookie, http.MethodDelete, "/api/v1/admin/accounts/99999999-9999-9999-9999-999999999999/sessions/"+entries[0].ID)
	expectStatus(t, resp, http.StatusNotFound, "unknown account", body)
}
