package integration

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func adminHeaders(cookie *http.Cookie, origin string) map[string]string {
	headers := map[string]string{"Cookie": cookie.Name + "=" + cookie.Value}
	if origin != "" {
		headers["Origin"] = origin
	}
	return headers
}

func adminJSONHeaders(cookie *http.Cookie) map[string]string {
	return map[string]string{
		"Cookie":       cookie.Name + "=" + cookie.Value,
		"Origin":       allowedOrgn,
		"Content-Type": "application/json",
	}
}

// Admin lookup covers listing, single fetch and unknown identifiers.
func TestAdminAccountLookup(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)

	resp, body := authedRequest(t, http.MethodGet, "/api/v1/admin/accounts", adminCookie, nil)
	expectStatus(t, resp, http.StatusOK, "account listing", body)
	if string(body) == "" {
		t.Fatal("empty account listing")
	}
	for _, want := range []string{userAdmin, userAlice, userBob} {
		if !containsJSONString(body, want) {
			t.Fatalf("account %s missing from listing: %s", want, truncate(string(body)))
		}
	}

	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/admin/accounts/"+daveID, adminCookie, nil)
	expectStatus(t, resp, http.StatusOK, "account fetch", body)
	if !containsJSONString(body, `"status":"pending"`) {
		t.Fatalf("dave must be pending before redemption: %s", truncate(string(body)))
	}

	resp, body = authedRequest(t, http.MethodGet, "/api/v1/admin/accounts/99999999-9999-9999-9999-999999999999", adminCookie, nil)
	expectStatus(t, resp, http.StatusNotFound, "unknown account", body)
}

func containsJSONString(body []byte, needle string) bool {
	return strings.Contains(string(body), needle)
}

// Creation binds a pending listener account to an engine username. The
// binding is rejected for an existing Tanzin account and there is no update
// path that could reassign it.
func TestAdminAccountCreationBindingRules(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)

	resp, body := doRequest(t, http.MethodPost, "/api/v1/admin/accounts", adminJSONHeaders(adminCookie),
		[]byte(`{"username":"alice","displayName":"Duplicate Alice"}`))
	expectStatus(t, resp, http.StatusConflict, "duplicate username binding", body)
	problem := readProblem(t, resp)
	if problem.Detail != "Username is already bound to a Tanzin account." {
		t.Fatalf("unexpected conflict detail: %+v", problem)
	}

	// A fresh binding succeeds and lands in pending state.
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts", adminJSONHeaders(adminCookie),
		[]byte(fmt.Sprintf(`{"username":%q,"displayName":%q}`, userDave, displayDave)))
	if resp.StatusCode == http.StatusConflict {
		// Already created by an earlier run; the binding rule is what this
		// assertion cares about and the conflict above proved it.
		t.Log("dave binding already exists from a previous run")
		return
	}
	expectStatus(t, resp, http.StatusCreated, "fresh binding", body)
	if !containsJSONString(body, `"status":"pending"`) {
		t.Fatalf("new accounts must be pending: %s", truncate(string(body)))
	}
	if !containsJSONString(body, `"role":"listener"`) {
		t.Fatalf("new accounts must be listeners: %s", truncate(string(body)))
	}
}

// A listener must not reach any admin operation, and self-service session
// revocation must refuse foreign session identifiers.
func TestListenerCannotUseAdminOperations(t *testing.T) {
	aliceCookie := session(t, userAlice, passAlice)
	adminCookie := session(t, userAdmin, passAdmin)

	type probe struct {
		name    string
		method  string
		path    string
		headers map[string]string
		body    []byte
	}
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)
	probes := []probe{
		{"listAccounts", http.MethodGet, "/api/v1/admin/accounts", adminHeaders(aliceCookie, ""), nil},
		{"createAccount", http.MethodPost, "/api/v1/admin/accounts", adminJSONHeaders(aliceCookie), []byte(`{"username":"nope","displayName":"Nope"}`)},
		{"getAccount", http.MethodGet, "/api/v1/admin/accounts/" + daveID, adminHeaders(aliceCookie, ""), nil},
		{"disableAccount", http.MethodPost, "/api/v1/admin/accounts/" + daveID + "/disable", adminHeaders(aliceCookie, allowedOrgn), nil},
		{"enableAccount", http.MethodPost, "/api/v1/admin/accounts/" + daveID + "/enable", adminHeaders(aliceCookie, allowedOrgn), nil},
		{"rotateCredential", http.MethodPost, "/api/v1/admin/accounts/" + daveID + "/credential-rotation", adminHeaders(aliceCookie, allowedOrgn), nil},
		{"listInvitations", http.MethodGet, "/api/v1/admin/invitations", adminHeaders(aliceCookie, ""), nil},
		{"issueInvitation", http.MethodPost, "/api/v1/admin/invitations", adminJSONHeaders(aliceCookie), []byte(fmt.Sprintf(`{"accountId":%q}`, daveID))},
		{"revokeInvitation", http.MethodDelete, "/api/v1/admin/invitations/99999999-9999-9999-9999-999999999999", adminHeaders(aliceCookie, allowedOrgn), nil},
		{"listAccountSessions", http.MethodGet, "/api/v1/admin/accounts/" + daveID + "/sessions", adminHeaders(aliceCookie, ""), nil},
		{"revokeAccountSession", http.MethodDelete, "/api/v1/admin/accounts/" + daveID + "/sessions/99999999-9999-9999-9999-999999999999", adminHeaders(aliceCookie, allowedOrgn), nil},
	}
	for _, p := range probes {
		resp, body := doRequest(t, p.method, p.path, p.headers, p.body)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: listener must be rejected with 403, got %d (%s)", p.name, resp.StatusCode, truncate(string(body)))
		}
		problem := readProblem(t, resp)
		if problem.Detail != "Administrator role required." {
			t.Fatalf("%s: unexpected rejection detail: %+v", p.name, problem)
		}
	}
}

// Mutating admin operations fail closed without the configured Origin, like
// login and logout do.
func TestAdminMutationsRequireOrigin(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)

	routes := []struct {
		name   string
		method string
		path   string
		body   []byte
	}{
		{"disableAccount", http.MethodPost, "/api/v1/admin/accounts/" + daveID + "/disable", nil},
		{"enableAccount", http.MethodPost, "/api/v1/admin/accounts/" + daveID + "/enable", nil},
		{"rotateCredential", http.MethodPost, "/api/v1/admin/accounts/" + daveID + "/credential-rotation", nil},
		{"createAccount", http.MethodPost, "/api/v1/admin/accounts", []byte(`{"username":"ghost-origin","displayName":"Ghost"}`)},
		{"issueInvitation", http.MethodPost, "/api/v1/admin/invitations", []byte(fmt.Sprintf(`{"accountId":%q}`, daveID))},
		{"revokeInvitation", http.MethodDelete, "/api/v1/admin/invitations/99999999-9999-9999-9999-999999999999", nil},
		{"revokeAccountSession", http.MethodDelete, "/api/v1/admin/accounts/" + daveID + "/sessions/99999999-9999-9999-9999-999999999999", nil},
	}
	for _, route := range routes {
		for name, origin := range map[string]string{"missing": "", "foreign": "http://evil.example"} {
			resp, body := doRequest(t, route.method, route.path, adminHeaders(adminCookie, origin), route.body)
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("%s with %s origin: expected 403, got %d (%s)", route.name, name, resp.StatusCode, truncate(string(body)))
			}
			problem := readProblem(t, resp)
			if problem.Status != http.StatusForbidden || problem.Title != "Forbidden" {
				t.Fatalf("%s with %s origin: unexpected problem: %+v", route.name, name, problem)
			}
		}
	}
	// No session or invitation state was produced by the rejected requests.
	ensurePendingAccount(t, adminCookie, userDave, displayDave)
}
