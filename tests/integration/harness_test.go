// Package integration verifies the increment 01 acceptance checks against the
// running Compose stack through the published Nginx entry point. It uses only
// the standard library and test-only fixture credentials.
package integration

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

// Test-only credentials mirroring scripts/bootstrap.sh.
const (
	urlAdmin    = "http://127.0.0.1:18080"
	userAdmin   = "admin"
	passAdmin   = "tanzin-admin-local"
	userAlice   = "alice"
	passAlice   = "tanzin-alice-local"
	userBob     = "bob"
	passBob     = "tanzin-bob-local"
	userCarol   = "carol"
	passCarol   = "tanzin-carol-local"
	allowedOrgn = "http://localhost:18080"
)

var baseURL = func() string {
	if value := os.Getenv("TANZIN_BASE_URL"); value != "" {
		return value
	}
	return urlAdmin
}()

var fixturesDir = func() string {
	if value := os.Getenv("TANZIN_FIXTURES_DIR"); value != "" {
		return value
	}
	return "../fixtures/music"
}()

type problemBody struct {
	Type      string `json:"type"`
	Title     string `json:"title"`
	Status    int    `json:"status"`
	Detail    string `json:"detail"`
	RequestID string `json:"requestId"`
}

func readProblem(t *testing.T, resp *http.Response) problemBody {
	t.Helper()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("reading problem body: %v", err)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/problem+json" {
		t.Fatalf("expected problem+json, got %q: %s", ct, string(body))
	}
	var problem problemBody
	if err := json.Unmarshal(body, &problem); err != nil {
		t.Fatalf("decoding problem body %q: %v", string(body), err)
	}
	return problem
}

func doRequest(t *testing.T, method, path string, headers map[string]string, body []byte) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, baseURL+path, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("building request: %v", err)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request %s %s failed (is the stack running?): %v", method, path, err)
	}
	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("reading response body: %v", err)
	}
	resp.Body = io.NopCloser(bytes.NewReader(respBody))
	return resp, respBody
}

// login signs in and returns the full login response and session cookie.
func login(t *testing.T, username, password string) (map[string]any, *http.Cookie) {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"username": username, "password": password})
	resp, body := doRequest(t, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}, payload)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login as %s failed: %d %s", username, resp.StatusCode, string(body))
	}
	var payloadJSON map[string]any
	if err := json.Unmarshal(body, &payloadJSON); err != nil {
		t.Fatalf("decoding login response: %v", err)
	}
	cookies := resp.Cookies()
	if len(cookies) == 0 {
		t.Fatalf("login as %s returned no session cookie", username)
	}
	return payloadJSON, cookies[0]
}

func authedRequest(t *testing.T, method, path string, cookie *http.Cookie, extra map[string]string) (*http.Response, []byte) {
	t.Helper()
	headers := map[string]string{"Cookie": cookie.Name + "=" + cookie.Value}
	for key, value := range extra {
		headers[key] = value
	}
	return doRequest(t, method, path, headers, nil)
}

func expectStatus(t *testing.T, resp *http.Response, want int, context string, body []byte) {
	t.Helper()
	if resp.StatusCode != want {
		t.Fatalf("%s: expected %d, got %d (%s)", context, want, resp.StatusCode, truncate(string(body)))
	}
}

func truncate(s string) string {
	if len(s) > 300 {
		return s[:300] + "..."
	}
	return s
}

func fixturePath(t *testing.T, relative string) string {
	t.Helper()
	path := filepath.Join(fixturesDir, relative)
	if _, err := os.Stat(path); err != nil {
		t.Skipf("fixture %s not available (run scripts/gen-fixtures.sh): %v", path, err)
	}
	return path
}

// findTrack searches for a fixture track and returns it.
func findTrack(t *testing.T, cookie *http.Cookie, query, wantTitle string) map[string]any {
	t.Helper()
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/search?q="+url.QueryEscape(query), cookie, nil)
	expectStatus(t, resp, http.StatusOK, "search", body)
	var results struct {
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(body, &results); err != nil {
		t.Fatalf("decoding search response: %v", err)
	}
	for _, track := range results.Tracks {
		if track["title"] == wantTitle {
			return track
		}
	}
	t.Fatalf("track %q not found in search results for %q: %s", wantTitle, query, truncate(string(body)))
	return nil
}

func newJarClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Jar: jar}
}

// sessionCache reuses logins across tests so the suite stays well below the
// login rate limits. Tests that exercise login semantics call login directly.
var sessionCache = map[string]*http.Cookie{}

func session(t *testing.T, username, password string) *http.Cookie {
	t.Helper()
	if cookie, ok := sessionCache[username]; ok {
		return cookie
	}
	_, cookie := login(t, username, password)
	sessionCache[username] = cookie
	return cookie
}
