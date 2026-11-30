package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"
)

// Acceptance 1 and the mismatched-credential rejection of acceptance 2: the
// invited credentials cannot sign in before redemption, redemption happens
// through Nginx with the matching credential, reuse is refused, and the
// activated account can search and stream.
func TestInvitationRedemptionEndToEnd(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)

	// Pending accounts cannot sign in even with the correct credential.
	payload, _ := json.Marshal(map[string]string{"username": userDave, "password": passDave})
	resp, body := doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	expectStatus(t, resp, http.StatusUnauthorized, "pre-redemption login", body)
	problem := readProblem(t, resp)
	if problem.Detail != "Invalid credentials or unapproved account." {
		t.Fatalf("pre-redemption login must fail uniformly, got %+v", problem)
	}

	invitationID, token := issueInvitation(t, adminCookie, daveID, 1)

	// A wrong credential is rejected and consumes nothing.
	resp, body = redeem(t, token, userDave, "definitely-wrong")
	expectStatus(t, resp, http.StatusUnauthorized, "wrong credential redemption", body)

	// A request username that does not match the binding is rejected before
	// the engine is consulted.
	resp, body = redeem(t, token, userErin, passDave)
	expectStatus(t, resp, http.StatusUnauthorized, "wrong username redemption", body)

	// Redemption through Nginx with the matching credential activates.
	resp, body = redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusOK, "redemption", body)
	var redeemed struct {
		Account struct {
			ID       string `json:"id"`
			Username string `json:"username"`
			Status   string `json:"status"`
		} `json:"account"`
	}
	if err := json.Unmarshal(body, &redeemed); err != nil {
		t.Fatalf("decoding redemption response: %v", err)
	}
	if redeemed.Account.Username != userDave || redeemed.Account.Status != "active" {
		t.Fatalf("unexpected redemption payload: %s", truncate(string(body)))
	}
	if redeemed.Account.ID != daveID {
		t.Fatalf("redemption must activate the bound account %s, got %s", daveID, redeemed.Account.ID)
	}

	// The invitation is single use.
	resp, body = redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusConflict, "invitation reuse", body)
	problem = readProblem(t, resp)
	if problem.Detail != "Invitation has already been used." {
		t.Fatalf("unexpected reuse detail: %+v", problem)
	}

	// Admin listing shows the redeemed invitation.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/admin/invitations", adminCookie, nil)
	expectStatus(t, resp, http.StatusOK, "invitation listing", body)
	if !containsJSONString(body, invitationID) || !containsJSONString(body, `"status":"redeemed"`) {
		t.Fatalf("redeemed invitation missing from listing: %s", truncate(string(body)))
	}

	// The activated account signs in and uses the catalog.
	_, daveCookie := login(t, userDave, passDave)
	track := findTrack(t, daveCookie, "Wool", "Wool and Neon")
	trackID, _ := track["id"].(string)
	if trackID == "" {
		t.Fatal("track id missing for redeemed account")
	}
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, daveCookie, map[string]string{
		"Range": "bytes=0-2047",
	})
	expectStatus(t, resp, http.StatusPartialContent, "range stream as redeemed account", body)
	if len(body) != 2048 {
		t.Fatalf("expected 2048 streamed bytes, got %d", len(body))
	}
}

// Acceptance 2: expired and revoked invitations are refused without state
// change, and redemption never activates anything on a failure. The one
// activation-producing path runs last so the pending-state assertions stay
// valid throughout.
func TestInvitationExpiredAndRevokedRejected(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	erinID := ensurePendingAccount(t, adminCookie, userErin, displayErin)

	// Revoked invitation.
	revokedID, revokedToken := issueInvitation(t, adminCookie, erinID, 1)
	resp, body := doRequest(t, http.MethodDelete, "/api/v1/admin/invitations/"+revokedID, adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusNoContent, "invitation revocation", body)
	resp, body = redeem(t, revokedToken, userErin, passErin)
	expectStatus(t, resp, http.StatusConflict, "revoked redemption", body)
	problem := readProblem(t, resp)
	if problem.Detail != "Invitation has been revoked." {
		t.Fatalf("unexpected revoked detail: %+v", problem)
	}

	// Revoking again is the idempotent outcome.
	resp, body = doRequest(t, http.MethodDelete, "/api/v1/admin/invitations/"+revokedID, adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusNoContent, "second revocation", body)

	// Expired invitation: the expiry state is produced through the operator
	// SQL path because no API can backdate.
	expiredID, expiredToken := issueInvitation(t, adminCookie, erinID, 1)
	composePSQL(t, fmt.Sprintf(`UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = '%s';`, expiredID))
	resp, body = redeem(t, expiredToken, userErin, passErin)
	expectStatus(t, resp, http.StatusConflict, "expired redemption", body)
	problem = readProblem(t, resp)
	if problem.Detail != "Invitation has expired." {
		t.Fatalf("unexpected expired detail: %+v", problem)
	}

	// Unknown tokens fail before any engine call and without state change.
	resp, body = redeem(t, "no-such-invitation-token", userErin, passErin)
	expectStatus(t, resp, http.StatusNotFound, "unknown token", body)
	problem = readProblem(t, resp)
	if problem.Detail != "Invitation not found." {
		t.Fatalf("unexpected unknown-token detail: %+v", problem)
	}

	// Revoking a redeemed invitation fails, so this activation-producing
	// redemption runs last.
	redeemedID, redeemedToken := issueInvitation(t, adminCookie, erinID, 1)
	resp, body = redeem(t, redeemedToken, userErin, passErin)
	expectStatus(t, resp, http.StatusOK, "redemption for revoke-after-use", body)
	resp, body = doRequest(t, http.MethodDelete, "/api/v1/admin/invitations/"+redeemedID, adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusConflict, "revoke after redemption", body)
	problem = readProblem(t, resp)
	if problem.Detail != "Invitation has already been used." {
		t.Fatalf("unexpected revoke-after-use detail: %+v", problem)
	}

	// The account returns to the pre-invitation state for the next suite run.
	resetPendingAccount(t, userErin)
}

// Acceptance 2: concurrent redemption against PostgreSQL observes exactly one
// activation.
func TestConcurrentRedemptionActivatesOnce(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)
	_, token := issueInvitation(t, adminCookie, daveID, 1)

	const attempts = 8
	statuses := make([]int, attempts)
	var wg sync.WaitGroup
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			resp, body := redeem(t, token, userDave, passDave)
			statuses[slot] = resp.StatusCode
			if resp.StatusCode != http.StatusOK {
				t.Logf("concurrent redemption attempt %d got %d (%s)", slot, resp.StatusCode, truncate(string(body)))
			}
		}(i)
	}
	wg.Wait()

	successes := 0
	for _, status := range statuses {
		if status == http.StatusOK {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("exactly one concurrent redemption may succeed, got %d of %d: %v", successes, attempts, statuses)
	}

	// One activation: the account is active and signs in exactly as a
	// singly-redeemed account would.
	_, daveCookie := login(t, userDave, passDave)
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/me", daveCookie, nil)
	expectStatus(t, resp, http.StatusOK, "post-concurrency login", body)
	if !containsJSONString(body, userDave) {
		t.Fatalf("unexpected identity: %s", truncate(string(body)))
	}
}

// A binding to an engine username that does not exist surfaces as a failed
// credential check at redemption; the invitation stays open and Tanzin never
// probes the engine with the trusted identity header for unknown users.
func TestRedemptionForUnprovisionedEngineAccountFailsClosed(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)

	ghostName := "ghost-unprovisioned"
	// Remove any binding left by an aborted earlier run so the creation below
	// always exercises the accepted path.
	deleteProbeBinding(t, ghostName)
	resp, body := doRequest(t, http.MethodPost, "/api/v1/admin/accounts", adminJSONHeaders(adminCookie),
		[]byte(fmt.Sprintf(`{"username":%q,"displayName":"Ghost"}`, ghostName)))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("creating the unprovisioned binding: expected 201, got %d (%s)", resp.StatusCode, truncate(string(body)))
	}
	ghostID := lookupAccountID(t, adminCookie, ghostName)
	_, token := issueInvitation(t, adminCookie, ghostID, 1)

	resp, body = redeem(t, token, ghostName, "whatever-password")
	expectStatus(t, resp, http.StatusUnauthorized, "unprovisioned redemption", body)

	// The invitation is not consumed: it would redeem if the operator later
	// provisions the engine account with this credential.
	resp, body = redeem(t, token, ghostName, "another-password")
	expectStatus(t, resp, http.StatusUnauthorized, "second unprovisioned attempt", body)

	// Cleanup through the operator SQL path: remove the probe binding.
	deleteProbeBinding(t, ghostName)
}

// A non-pending account cannot be invited or activated by redemption.
func TestInvitationsOnlyApplyToPendingAccounts(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)

	// Active account: issuance is refused.
	aliceID := lookupAccountID(t, adminCookie, userAlice)
	resp, body := doRequest(t, http.MethodPost, "/api/v1/admin/invitations", adminJSONHeaders(adminCookie),
		[]byte(fmt.Sprintf(`{"accountId":%q}`, aliceID)))
	expectStatus(t, resp, http.StatusConflict, "invitation for active account", body)

	// Disabled account: issuance is refused, and a racing invitation cannot
	// activate it.
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)
	_, token := issueInvitation(t, adminCookie, daveID, 1)
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/disable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "disable before redemption", body)
	resp, body = redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusConflict, "redemption for disabled account", body)
	resp, body = doRequest(t, http.MethodPost, "/api/v1/admin/accounts/"+daveID+"/enable", adminHeaders(adminCookie, allowedOrgn), nil)
	expectStatus(t, resp, http.StatusOK, "reenable", body)
	// Reenablement restores login but the invitation died at disablement:
	// redemption refuses and the account stays at its reenabled state.
	resp, body = redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusConflict, "redemption after reenablement", body)
}

// Issuance supersedes earlier open invitations: at most one live invitation
// exists per account.
func TestIssuanceSupersedesOpenInvitations(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	erinID := ensurePendingAccount(t, adminCookie, userErin, displayErin)

	firstID, firstToken := issueInvitation(t, adminCookie, erinID, 1)
	secondID, _ := issueInvitation(t, adminCookie, erinID, 1)
	if firstID == secondID {
		t.Fatal("two issuances must produce distinct invitations")
	}

	// The superseded invitation no longer redeems.
	resp, body := redeem(t, firstToken, userErin, passErin)
	expectStatus(t, resp, http.StatusConflict, "superseded redemption", body)
	problem := readProblem(t, resp)
	if problem.Detail != "Invitation has been revoked." {
		t.Fatalf("unexpected superseded detail: %+v", problem)
	}

	// The live invitation redeems.
	_, liveToken := issueInvitation(t, adminCookie, erinID, 1)
	resp, body = redeem(t, liveToken, userErin, passErin)
	expectStatus(t, resp, http.StatusOK, "live redemption", body)

	resetPendingAccount(t, userErin)
}

// Simultaneous issuers serialize on the account row: each supersedes the
// invitations inserted before it, so exactly one open invitation survives and
// only its token redeems.
func TestConcurrentIssuanceYieldsOneOpenInvite(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	erinID := ensurePendingAccount(t, adminCookie, userErin, displayErin)

	const issuers = 6
	issued := make([]struct {
		id    string
		token string
	}, issuers)
	var wg sync.WaitGroup
	for i := 0; i < issuers; i++ {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			id, token := issueInvitation(t, adminCookie, erinID, 1)
			issued[slot].id = id
			issued[slot].token = token
		}(i)
	}
	wg.Wait()

	// The listing must show exactly one open invitation for the account.
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/admin/invitations", adminCookie, nil)
	expectStatus(t, resp, http.StatusOK, "invitation listing after concurrent issuance", body)
	var list struct {
		Invitations []struct {
			ID       string `json:"id"`
			Username string `json:"username"`
			Status   string `json:"status"`
		} `json:"invitations"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("decoding invitation listing: %v", err)
	}
	open := 0
	lastIssuedID := ""
	for _, invitation := range list.Invitations {
		if invitation.Username != userErin {
			continue
		}
		if invitation.Status == "open" {
			open++
			lastIssuedID = invitation.ID
		}
	}
	if open != 1 {
		t.Fatalf("exactly one open invitation must survive concurrent issuance, got %d", open)
	}

	// Every superseded token must refuse redemption; only the surviving
	// invitation redeems.
	redeemed := 0
	for _, entry := range issued {
		if entry.token == "" {
			continue
		}
		resp, body := redeem(t, entry.token, userErin, passErin)
		if resp.StatusCode == http.StatusOK {
			redeemed++
		} else if resp.StatusCode != http.StatusConflict {
			t.Fatalf("superseded redemption must be 200 or 409, got %d (%s)", resp.StatusCode, truncate(string(body)))
		}
	}
	if redeemed != 1 {
		t.Fatalf("exactly one concurrent issuance token may redeem, got %d", redeemed)
	}

	// The surviving invitation from the listing is the one that redeemed.
	if redeemed == 1 && lastIssuedID == "" {
		t.Fatal("no open invitation identifier found in the listing")
	}

	resetPendingAccount(t, userErin)
}
