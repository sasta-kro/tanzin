package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"testing"
)

// Invitation operations are rate limited per client address. These probes
// deliberately exhaust the shared per-minute windows, so they are gated
// behind TANZIN_RATE_LIMIT_PROBES and ordered after the browser suite (which
// issues invitations) and before the smoke checks. Run them through
// `make test-ratelimit`; plain `go test` skips them so a browser or
// integration run never waits out a burned window.
func requireRateLimitWindow(t *testing.T) {
	t.Helper()
	if os.Getenv("TANZIN_RATE_LIMIT_PROBES") == "" {
		t.Skip("rate-limit probes burn the shared windows; run via make test-ratelimit")
	}
}

func TestRedemptionRateLimit(t *testing.T) {
	requireRateLimitWindow(t)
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
	requireRateLimitWindow(t)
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
