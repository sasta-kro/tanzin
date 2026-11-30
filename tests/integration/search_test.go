package integration

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestSearchFindsTaggedFixtures(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	// Track title match with tagged artist and album.
	track := findTrack(t, cookie, "Wool", "Wool and Neon")
	if track["artist"] != "Hana Ferro" || track["album"] != "Wool and Neon" {
		t.Fatalf("unexpected track metadata: %+v", track)
	}
	if id, _ := track["id"].(string); id == "" || len(id) < 4 {
		t.Fatalf("track id missing: %+v", track)
	}
	if ms, ok := track["durationMs"].(float64); !ok || ms <= 0 {
		t.Fatalf("durationMs missing: %+v", track)
	}

	// Second artist is reachable too.
	track = findTrack(t, cookie, "Ballast", "Ballast Hymn")
	if track["artist"] != "Kesh Harbor" || track["album"] != "Tideglass" {
		t.Fatalf("unexpected track metadata: %+v", track)
	}
}

func TestSearchIsBounded(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	// limit is clamped to the contract maximum.
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/search?q=Wool&limit=1000", cookie, nil)
	expectStatus(t, resp, http.StatusOK, "clamped search", body)
	var results struct {
		Limit  int              `json:"limit"`
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(body, &results); err != nil {
		t.Fatalf("decoding search response: %v", err)
	}
	if results.Limit > 50 {
		t.Fatalf("limit not clamped: %d", results.Limit)
	}

	// Nonpositive limits are rejected.
	for _, limit := range []string{"0", "-5"} {
		resp, body = authedRequest(t, http.MethodGet, "/api/v1/search?q=Wool&limit="+limit, cookie, nil)
		expectStatus(t, resp, http.StatusBadRequest, "nonpositive limit "+limit, body)
	}

	// The 100-character query bound is measured in Unicode characters: 100
	// two-byte runes are accepted, 101 are rejected.
	hundredRunes := strings.Repeat("あ", 100)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/search?q="+url.QueryEscape(hundredRunes), cookie, nil)
	expectStatus(t, resp, http.StatusOK, "100-rune query", body)
	hundredOneRunes := strings.Repeat("あ", 101)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/search?q="+url.QueryEscape(hundredOneRunes), cookie, nil)
	expectStatus(t, resp, http.StatusBadRequest, "101-rune query", body)

	// Missing q fails as a Problem Details client error from the generated
	// request validation callback.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/search", cookie, nil)
	expectStatus(t, resp, http.StatusBadRequest, "missing q", body)
	missing := readProblem(t, resp)
	if missing.Title != "Bad Request" || missing.Status != http.StatusBadRequest {
		t.Fatalf("expected problem details for missing q, got %+v", missing)
	}

	// Empty results are a 200 with empty sections, not an error.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/search?q=zzzzno-such-artist-zzzz", cookie, nil)
	expectStatus(t, resp, http.StatusOK, "empty search", body)
	_ = json.Unmarshal(body, &results)
	if len(results.Tracks) != 0 {
		t.Fatalf("expected no tracks, got %d", len(results.Tracks))
	}
}

func TestSearchRequiresAuthentication(t *testing.T) {
	resp, body := doRequest(t, http.MethodGet, "/api/v1/search?q=Wool", nil, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "unauthenticated search", body)
	problem := readProblem(t, resp)
	if problem.Title != "Unauthorized" {
		t.Fatalf("unexpected problem title: %+v", problem)
	}
}
