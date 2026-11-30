package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
)

// Invitation operations are rate limited per client address. This suite runs
// last on purpose: exhausting the windows here keeps the limiters out of the
// other suites' way.
func TestRedemptionRateLimit(t *testing.T) {
	attempts := 70
	sawLimit := false
	for i := 0; i < attempts; i++ {
		resp, body := redeemProbe(t, fmt.Sprintf("rate-limit-probe-%d", i), userAlice, "wrong")
		if resp.StatusCode == http.StatusTooManyRequests {
			sawLimit = true
			break
		}
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("rate limit probe %d: expected 404 until the limit, got %d (%s)", i, resp.StatusCode, truncate(string(body)))
		}
	}
	if !sawLimit {
		t.Fatalf("no 429 observed across %d redemption attempts", attempts)
	}
}

func TestInvitationIssueRateLimit(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	aliceID := lookupAccountID(t, adminCookie, userAlice)

	attempts := 40
	sawLimit := false
	for i := 0; i < attempts; i++ {
		payload, _ := json.Marshal(map[string]any{"accountId": aliceID, "expiresInHours": 168})
		resp, body := doRequest(t, http.MethodPost, "/api/v1/admin/invitations", map[string]string{
			"Content-Type": "application/json",
			"Origin":       allowedOrgn,
			"Cookie":       adminCookie.Name + "=" + adminCookie.Value,
		}, payload)
		if resp.StatusCode == http.StatusTooManyRequests {
			sawLimit = true
			break
		}
		// Issuance against an active account is a conflict; the limiter still
		// counts the attempt, so no invitation state is produced here.
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("issuance probe %d: expected 409 until the limit, got %d (%s)", i, resp.StatusCode, truncate(string(body)))
		}
	}
	if !sawLimit {
		t.Fatalf("no 429 observed across %d issuance attempts", attempts)
	}
}
