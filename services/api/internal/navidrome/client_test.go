package navidrome

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func subsonicBody(status string, code int, message string) []byte {
	body := map[string]any{
		"subsonic-response": map[string]any{
			"status": status,
		},
	}
	if status == "failed" {
		body["subsonic-response"].(map[string]any)["error"] = map[string]any{
			"code":    code,
			"message": message,
		}
	}
	raw, _ := json.Marshal(body)
	return raw
}

func TestCheckCredentialsAcceptsValid(t *testing.T) {
	var seenAuthHeader string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rest/ping" {
			t.Fatalf("expected /rest/ping, got %s", r.URL.Path)
		}
		seenAuthHeader = r.Header.Get("Remote-User")
		for _, param := range []string{"u", "t", "s", "v", "c"} {
			if r.URL.Query().Get(param) == "" {
				t.Fatalf("missing %s parameter", param)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(subsonicBody("ok", 0, ""))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	ok, err := client.CheckCredentials(context.Background(), "alice", "pw")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !ok {
		t.Fatal("expected credentials to verify")
	}
	if seenAuthHeader != "" {
		t.Fatalf("credential check must not carry the identity header, got %q", seenAuthHeader)
	}
}

// Navidrome answers wrong credentials with HTTP 200 and a failed body. That
// pattern must map to a rejection, not an engine fault.
func TestCheckCredentialsRejectsFailureInOKBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(subsonicBody("failed", subsonicCodeWrongCredentials, "Wrong username or password."))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	ok, err := client.CheckCredentials(context.Background(), "alice", "wrong")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if ok {
		t.Fatal("expected credentials to be rejected")
	}
}

func TestCheckCredentialsMapsEngineFault(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.CheckCredentials(context.Background(), "alice", "pw")
	if !errors.Is(err, ErrUpstream) {
		t.Fatalf("expected ErrUpstream, got %v", err)
	}
}

// Transport failures embed the full request URL, which for credential checks
// carries the Subsonic token and salt. The error that reaches logging must
// retain none of that material.
func TestCredentialCheckFailureErrorIsSafe(t *testing.T) {
	client, err := NewClient("http://127.0.0.1:1", "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	username := "secret-username-material"
	password := "super-secret-credential-material-42"
	_, err = client.CheckCredentials(context.Background(), username, password)
	if err == nil {
		t.Fatal("expected an error from a closed upstream")
	}
	if !errors.Is(err, ErrUpstream) {
		t.Fatalf("expected ErrUpstream, got %v", err)
	}
	safe := []string{
		username,
		password,
		"rest/ping",
		"http://",
		"url.Values",
		"t=",
		"s=",
		"u=",
		"&",
	}
	rendered := err.Error()
	for _, leak := range safe {
		if strings.Contains(rendered, leak) {
			t.Fatalf("error text retains forbidden material %q: %s", leak, rendered)
		}
	}
}

func TestCredentialCheckDiscardsUpstreamErrorText(t *testing.T) {
	const upstreamDetail = "synthetic credential-bearing detail"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(subsonicBody("failed", 0, upstreamDetail))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.CheckCredentials(context.Background(), "alice", "test-password")
	var subErr *SubsonicError
	if !errors.As(err, &subErr) {
		t.Fatalf("expected SubsonicError, got %v", err)
	}
	if strings.Contains(err.Error(), upstreamDetail) {
		t.Fatal("credential check error retained upstream detail")
	}
}

func TestSearchParsesResultsAndSendsIdentityHeader(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Remote-User") != "alice" {
			t.Fatalf("expected mapped identity header, got %q", r.Header.Get("Remote-User"))
		}
		if r.URL.Query().Get("query") != "wool" {
			t.Fatalf("expected query, got %q", r.URL.Query().Get("query"))
		}
		if r.URL.Query().Get("songCount") != "5" {
			t.Fatalf("expected bounded songCount=5, got %q", r.URL.Query().Get("songCount"))
		}
		_, _ = w.Write([]byte(`{
			"subsonic-response": {
				"status": "ok",
				"searchResult3": {
					"song": [{
						"id": "mf-1", "title": "Wool and Neon", "artist": "Hana Ferro",
						"artistId": "ar-1", "album": "Wool and Neon", "albumId": "al-1",
						"track": 1, "discNumber": 1, "year": 2025, "duration": 62.08
					}],
					"artist": [{"id": "ar-1", "name": "Hana Ferro"}],
					"album": [{"id": "al-1", "name": "Wool and Neon", "artist": "Hana Ferro", "artistId": "ar-1", "year": 2025}]
				}
			}
		}`))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	songs, artists, albums, err := client.Search(context.Background(), "alice", "wool", 5, 5, 5)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(songs) != 1 || songs[0].Title != "Wool and Neon" || songs[0].DurationMs != 62080 {
		t.Fatalf("unexpected songs: %+v", songs)
	}
	if len(artists) != 1 || artists[0].Name != "Hana Ferro" {
		t.Fatalf("unexpected artists: %+v", artists)
	}
	if len(albums) != 1 || albums[0].Name != "Wool and Neon" || albums[0].Year != 2025 {
		t.Fatalf("unexpected albums: %+v", albums)
	}
}

func TestSearchMapsFailureBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(subsonicBody("failed", 0, "boom"))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	_, _, _, err = client.Search(context.Background(), "alice", "x", 5, 5, 5)
	var subErr *SubsonicError
	if !errors.As(err, &subErr) {
		t.Fatalf("expected SubsonicError, got %v", err)
	}
}

func TestNewStreamRequestCarriesOnlyValidatedInputs(t *testing.T) {
	client, err := NewClient("http://navidrome:4533", "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	req, err := client.NewStreamRequest(context.Background(), "alice", "mf-1")
	if err != nil {
		t.Fatal(err)
	}
	if req.URL.Path != "/rest/stream" || req.URL.Query().Get("id") != "mf-1" {
		t.Fatalf("unexpected stream URL: %s", req.URL)
	}
	if req.URL.Query().Get("format") != "raw" {
		t.Fatalf("Original delivery must pin format=raw, got %q", req.URL.Query().Get("format"))
	}
	if req.Header.Get("Remote-User") != "alice" {
		t.Fatalf("expected mapped identity header, got %q", req.Header.Get("Remote-User"))
	}
	if req.Header.Get("Cookie") != "" || req.Header.Get("Authorization") != "" {
		t.Fatal("stream request must not carry client credentials")
	}
	if !strings.Contains(req.URL.RawQuery, "f=json") {
		t.Fatal("stream request must request JSON error bodies")
	}
}

func TestArtistsPageBeyondFiveHundred(t *testing.T) {
	artists := make([]map[string]string, 503)
	for index := range artists {
		artists[index] = map[string]string{"id": fmt.Sprint(index), "name": fmt.Sprintf("Artist %03d", index)}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"subsonic-response": map[string]any{
				"status":  "ok",
				"artists": map[string]any{"index": []map[string]any{{"artist": artists}}},
			},
		})
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	page, err := client.Artists(context.Background(), "alice", 2, 501)
	if err != nil || len(page) != 2 || page[0].ID != "501" || page[1].ID != "502" {
		t.Fatalf("unexpected artist page: %+v, err: %v", page, err)
	}
}
