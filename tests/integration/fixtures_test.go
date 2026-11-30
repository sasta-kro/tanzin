package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Fixture accounts for the increment 02 lifecycle checks. Dave and erin have
// Navidrome accounts only (provisioned by scripts/bootstrap.sh); their Tanzin
// rows are created through the admin API and reset through the operator SQL
// path, mirroring the real onboarding and repeat-run determinism.
const (
	userDave      = "dave"
	passDave      = "tanzin-dave-local"
	passDaveReset = "tanzin-dave-reset"
	displayDave   = "Dave Invited"

	userErin    = "erin"
	passErin    = "tanzin-erin-local"
	displayErin = "Erin Invited"
)

// composeDir resolves the dedicated Compose project directory. The project
// name is pinned inside compose.yml, so tests target the tanzin-inc01 stack
// regardless of the working directory.
func composeDir(t *testing.T) string {
	t.Helper()
	dir := os.Getenv("TANZIN_COMPOSE_DIR")
	if dir == "" {
		dir = "../.."
	}
	resolved, err := filepath.Abs(dir)
	if err != nil {
		t.Skipf("composing directory unavailable: %v", err)
	}
	if resolved != filepath.Clean(resolved) {
		t.Skipf("unresolved path %q", dir)
	}
	if _, err := os.Stat(filepath.Join(resolved, "compose.yml")); err != nil {
		t.Skipf("no compose project at %s (run make up for the fixture stack)", resolved)
	}
	return resolved
}

// composePSQL runs one operator SQL statement against the fixture database.
// This is the same controlled operator path the bootstrap uses; it exists so
// tests can produce states the public API must not offer, such as an expired
// invitation.
func composePSQL(t *testing.T, statement string) string {
	t.Helper()
	dir := composeDir(t)
	cmd := exec.Command("docker", "compose", "-f", filepath.Join(dir, "compose.yml"),
		"exec", "-T", "postgres", "psql", "-U", "tanzin", "-d", "tanzin",
		"-v", "ON_ERROR_STOP=1", "-A", "-t", "-c", statement)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Skipf("operator SQL failed (is the fixture stack running?): %v: %s", err, truncate(string(out)))
	}
	return strings.TrimSpace(string(out))
}

// resetFixturePassword runs the operator password reset for one fixture
// account through the supported Navidrome CLI.
func resetFixturePassword(t *testing.T, username, password string) {
	t.Helper()
	dir := composeDir(t)
	script := filepath.Join(dir, "scripts", "reset-fixture-password.sh")
	if _, err := os.Stat(script); err != nil {
		t.Skipf("reset script unavailable: %v", err)
	}
	cmd := exec.Command("bash", script, username, password)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("fixture password reset failed for %s: %v: %s", username, err, truncate(string(out)))
	}
}

// resetPendingAccount moves a fixture account back to the pre-invitation
// state: pending, never activated, epoch zero, no invitations, no live
// sessions.
func resetPendingAccount(t *testing.T, username string) {
	t.Helper()
	composePSQL(t, fmt.Sprintf(`DELETE FROM invitations WHERE user_id IN (SELECT id FROM users WHERE navidrome_username = '%s');
UPDATE users SET status = 'pending', credential_epoch = 0, activated_at = NULL WHERE navidrome_username = '%s';
DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE navidrome_username = '%s');`, username, username, username))
}

// ensurePendingAccount returns the account identifier for a fixture username,
// creating the pending Tanzin account through the admin API when missing.
func ensurePendingAccount(t *testing.T, adminCookie *http.Cookie, username, displayName string) string {
	t.Helper()
	resetPendingAccount(t, username)
	id := lookupAccountID(t, adminCookie, username)
	if id != "" {
		return id
	}
	resp, body := doRequest(t, http.MethodPost, "/api/v1/admin/accounts", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
		"Cookie":       adminCookie.Name + "=" + adminCookie.Value,
	}, []byte(fmt.Sprintf(`{"username":%q,"displayName":%q}`, username, displayName)))
	expectStatus(t, resp, http.StatusCreated, "create pending account "+username, body)
	id = lookupAccountID(t, adminCookie, username)
	if id == "" {
		t.Fatalf("pending account %s missing after creation", username)
	}
	return id
}

func lookupAccountID(t *testing.T, adminCookie *http.Cookie, username string) string {
	t.Helper()
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/admin/accounts", adminCookie, nil)
	expectStatus(t, resp, http.StatusOK, "account lookup", body)
	var list struct {
		Accounts []struct {
			ID       string `json:"id"`
			Username string `json:"username"`
		} `json:"accounts"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("decoding account listing: %v", err)
	}
	for _, account := range list.Accounts {
		if account.Username == username {
			return account.ID
		}
	}
	return ""
}

// issueInvitation issues one invitation and returns its identifier and
// one-time token, waiting out the limiter window when a rerun collides with
// the rate-limit probes.
func issueInvitation(t *testing.T, adminCookie *http.Cookie, accountID string, hours int) (string, string) {
	t.Helper()
	payload := fmt.Sprintf(`{"accountId":%q}`, accountID)
	if hours > 0 {
		payload = fmt.Sprintf(`{"accountId":%q,"expiresInHours":%d}`, accountID, hours)
	}
	headers := map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
		"Cookie":       adminCookie.Name + "=" + adminCookie.Value,
	}
	deadline := time.Now().Add(70 * time.Second)
	for {
		resp, body := doRequest(t, http.MethodPost, "/api/v1/admin/invitations", headers, []byte(payload))
		if resp.StatusCode == http.StatusTooManyRequests && time.Now().Before(deadline) {
			time.Sleep(3 * time.Second)
			continue
		}
		expectStatus(t, resp, http.StatusCreated, "issue invitation", body)
		var issued struct {
			ID    string `json:"id"`
			Token string `json:"token"`
		}
		if err := json.Unmarshal(body, &issued); err != nil {
			t.Fatalf("decoding invitation response: %v", err)
		}
		if issued.Token == "" || issued.ID == "" {
			t.Fatalf("incomplete invitation response: %s", truncate(string(body)))
		}
		return issued.ID, issued.Token
	}
}

// redeem posts one redemption attempt through the published Nginx entry
// point, waiting out the limiter window when a rerun collides with the
// rate-limit probes.
func redeem(t *testing.T, token, username, password string) (*http.Response, []byte) {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"token": token, "username": username, "password": password})
	headers := map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}
	deadline := time.Now().Add(70 * time.Second)
	for {
		resp, body := doRequest(t, http.MethodPost, "/api/v1/invitations/redeem", headers, payload)
		if resp.StatusCode == http.StatusTooManyRequests && time.Now().Before(deadline) {
			time.Sleep(3 * time.Second)
			continue
		}
		return resp, body
	}
}

// redeemProbe posts one redemption attempt with no limiter-window retry, so
// the rate-limit probe observes the limiter's own 429.
func redeemProbe(t *testing.T, token, username, password string) (*http.Response, []byte) {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"token": token, "username": username, "password": password})
	return doRequest(t, http.MethodPost, "/api/v1/invitations/redeem", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
}

// deleteProbeBinding removes a probe account binding and its invitations
// through the operator SQL path. Tests call it before creating probe
// bindings so aborted earlier runs cannot turn the creation into a conflict.
func deleteProbeBinding(t *testing.T, username string) {
	t.Helper()
	composePSQL(t, fmt.Sprintf(`DELETE FROM invitations WHERE user_id IN (SELECT id FROM users WHERE navidrome_username = '%s');
DELETE FROM users WHERE navidrome_username = '%s';`, username, username))
}
