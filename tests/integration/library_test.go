// Increment 04 acceptance checks for the private library and listening
// history, verified against the running Compose stack.
package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// authedJSON sends a cookie-authenticated JSON request with the allowed
// Origin, the shape every playlist, like and playback mutation requires.
func authedJSON(t *testing.T, method, path string, cookie *http.Cookie, payload []byte) (*http.Response, []byte) {
	t.Helper()
	headers := map[string]string{
		"Cookie":       cookie.Name + "=" + cookie.Value,
		"Content-Type": "application/json",
		"Origin":       allowedOrgn,
	}
	return doRequest(t, method, path, headers, payload)
}

type playlistSummary struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	TrackCount int    `json:"trackCount"`
	Revision   string `json:"revision"`
	UpdatedAt  string `json:"updatedAt"`
}

type trackRef struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Artist     string `json:"artist"`
	Album      string `json:"album"`
	DurationMs int    `json:"durationMs"`
}

type playlistDetailBody struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	TrackCount int        `json:"trackCount"`
	Revision   string     `json:"revision"`
	UpdatedAt  string     `json:"updatedAt"`
	Tracks     []trackRef `json:"tracks"`
}

func createPlaylist(t *testing.T, cookie *http.Cookie, name string) playlistDetailBody {
	t.Helper()
	resp, body := authedJSON(t, http.MethodPost, "/api/v1/playlists", cookie, []byte(fmt.Sprintf(`{"name":%q}`, name)))
	expectStatus(t, resp, http.StatusCreated, "create playlist", body)
	var detail playlistDetailBody
	if err := json.Unmarshal(body, &detail); err != nil {
		t.Fatalf("decoding created playlist: %v", err)
	}
	if detail.ID == "" || detail.Revision == "" {
		t.Fatalf("created playlist must carry id and revision: %s", string(body))
	}
	return detail
}

func setPlaylistTracks(t *testing.T, cookie *http.Cookie, playlistID string, trackIDs []string, revision string) (*http.Response, []byte) {
	t.Helper()
	requestBody := map[string]any{"trackIds": trackIDs}
	if revision != "" {
		requestBody["revision"] = revision
	}
	payload, _ := json.Marshal(requestBody)
	return authedJSON(t, http.MethodPut, "/api/v1/playlists/"+playlistID+"/tracks", cookie, payload)
}

func getPlaylist(t *testing.T, cookie *http.Cookie, playlistID string) (*http.Response, []byte) {
	t.Helper()
	return authedRequest(t, http.MethodGet, "/api/v1/playlists/"+playlistID, cookie, nil)
}

func decodePlaylist(t *testing.T, body []byte) playlistDetailBody {
	t.Helper()
	var detail playlistDetailBody
	if err := json.Unmarshal(body, &detail); err != nil {
		t.Fatalf("decoding playlist detail: %v (%s)", err, truncate(string(body)))
	}
	return detail
}

func trackTitles(detail playlistDetailBody) []string {
	titles := make([]string, 0, len(detail.Tracks))
	for _, track := range detail.Tracks {
		titles = append(titles, track.Title)
	}
	return titles
}

func titlesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// One owned playlist survives reload, supports duplicate entries, reordering
// and full lifecycle management; other listeners cannot read, search for or
// change it; a stale edit receives a recoverable conflict.
func TestPlaylistLifecycleOwnershipAndConflict(t *testing.T) {
	alice := session(t, userAlice, passAlice)
	bob := session(t, userBob, passBob)

	wool := findTrack(t, alice, "Wool and Neon", "Wool and Neon")
	copper := findTrack(t, alice, "Copper Kettle", "Copper Kettle")
	static := findTrack(t, alice, "Static Bouquet", "Static Bouquet")
	woolID := wool["id"].(string)
	copperID := copper["id"].(string)
	staticID := static["id"].(string)

	created := createPlaylist(t, alice, "Integration Mix")
	defer func() {
		resp, _ := authedRequest(t, http.MethodDelete, "/api/v1/playlists/"+created.ID, alice, map[string]string{"Origin": allowedOrgn})
		if resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusNotFound {
			t.Logf("cleanup delete failed: %d", resp.StatusCode)
		}
	}()

	// Duplicate entries are preserved as distinct occurrences.
	ordered := []string{woolID, copperID, woolID, staticID}
	resp, body := setPlaylistTracks(t, alice, created.ID, ordered, "")
	expectStatus(t, resp, http.StatusOK, "set tracks", body)
	updated := decodePlaylist(t, body)
	if updated.TrackCount != 4 {
		t.Fatalf("expected 4 entries with the duplicate kept, got %d", updated.TrackCount)
	}
	want := []string{"Wool and Neon", "Copper Kettle", "Wool and Neon", "Static Bouquet"}
	if !titlesEqual(trackTitles(updated), want) {
		t.Fatalf("order not preserved: %v", trackTitles(updated))
	}

	// The playlist survives a reload with the same order and revision.
	resp, body = getPlaylist(t, alice, created.ID)
	expectStatus(t, resp, http.StatusOK, "reload playlist", body)
	reloaded := decodePlaylist(t, body)
	if !titlesEqual(trackTitles(reloaded), want) || reloaded.Revision != updated.Revision {
		t.Fatalf("reload drifted: %v rev %s", trackTitles(reloaded), reloaded.Revision)
	}

	// Reordering moves the duplicate occurrence independently.
	resp, body = setPlaylistTracks(t, alice, created.ID, []string{copperID, woolID, staticID, woolID}, reloaded.Revision)
	expectStatus(t, resp, http.StatusOK, "reorder", body)
	reordered := decodePlaylist(t, body)
	if !titlesEqual(trackTitles(reordered), []string{"Copper Kettle", "Wool and Neon", "Static Bouquet", "Wool and Neon"}) {
		t.Fatalf("reorder not applied: %v", trackTitles(reordered))
	}

	// A different listener cannot read, search for or change the playlist.
	resp, body = getPlaylist(t, bob, created.ID)
	expectStatus(t, resp, http.StatusNotFound, "foreign read", body)
	if problem := readProblem(t, resp); problem.Status != 404 {
		t.Fatalf("foreign read must be a problem detail, got %+v", problem)
	}
	resp, body = setPlaylistTracks(t, bob, created.ID, []string{copperID}, "")
	expectStatus(t, resp, http.StatusNotFound, "foreign edit", body)
	resp, body = authedRequest(t, http.MethodDelete, "/api/v1/playlists/"+created.ID, bob, map[string]string{"Origin": allowedOrgn})
	expectStatus(t, resp, http.StatusNotFound, "foreign delete", body)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/playlists", bob, nil)
	expectStatus(t, resp, http.StatusOK, "foreign list", body)
	var bobList struct {
		Playlists []playlistSummary `json:"playlists"`
	}
	if err := json.Unmarshal(body, &bobList); err != nil {
		t.Fatalf("decoding bob playlist list: %v", err)
	}
	for _, playlist := range bobList.Playlists {
		if playlist.ID == created.ID {
			t.Fatal("alice's playlist appeared in bob's listing")
		}
	}

	// A stale edit receives a recoverable conflict and changes nothing.
	staleRevision := reordered.Revision
	resp, body = setPlaylistTracks(t, alice, created.ID, []string{copperID}, reordered.Revision)
	expectStatus(t, resp, http.StatusOK, "shorten", body)
	resp, body = setPlaylistTracks(t, alice, created.ID, []string{staticID, woolID}, staleRevision)
	expectStatus(t, resp, http.StatusConflict, "stale edit", body)
	problem := readProblem(t, resp)
	if problem.Status != 409 || !strings.Contains(problem.Detail, "changed") {
		t.Fatalf("conflict problem must explain the stale state: %+v", problem)
	}
	resp, body = getPlaylist(t, alice, created.ID)
	current := decodePlaylist(t, body)
	if !titlesEqual(trackTitles(current), []string{"Copper Kettle"}) {
		t.Fatalf("stale edit changed the playlist: %v", trackTitles(current))
	}

	// Recovery on the fresh state applies the intended edit.
	resp, body = setPlaylistTracks(t, alice, created.ID, []string{staticID, woolID}, current.Revision)
	expectStatus(t, resp, http.StatusOK, "recovering edit", body)
	recovered := decodePlaylist(t, body)
	if !titlesEqual(trackTitles(recovered), []string{"Static Bouquet", "Wool and Neon"}) {
		t.Fatalf("recovered edit not applied: %v", trackTitles(recovered))
	}

	// Rename with a fresh revision; an unknown track id fails closed.
	resp, body = authedJSON(t, http.MethodPatch, "/api/v1/playlists/"+created.ID, alice, []byte(fmt.Sprintf(`{"name":%q,"revision":%q}`, "Renamed Mix", recovered.Revision)))
	expectStatus(t, resp, http.StatusOK, "rename", body)
	if renamed := decodePlaylist(t, body); renamed.Name != "Renamed Mix" {
		t.Fatalf("rename not applied: %s", renamed.Name)
	}
	resp, body = setPlaylistTracks(t, alice, created.ID, []string{"tr-does-not-exist"}, "")
	expectStatus(t, resp, http.StatusBadRequest, "unknown track edit", body)
	resp, body = getPlaylist(t, alice, created.ID)
	if renamed := decodePlaylist(t, body); renamed.TrackCount != 2 {
		t.Fatalf("failed edit changed the playlist: %d", renamed.TrackCount)
	}

	// Playlists are listed for the owner with the current state.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/playlists", alice, nil)
	expectStatus(t, resp, http.StatusOK, "owner list", body)
	var aliceList struct {
		Playlists []playlistSummary `json:"playlists"`
	}
	if err := json.Unmarshal(body, &aliceList); err != nil {
		t.Fatalf("decoding alice playlist list: %v", err)
	}
	found := false
	for _, playlist := range aliceList.Playlists {
		if playlist.ID == created.ID {
			found = true
			if playlist.TrackCount != 2 || playlist.Name != "Renamed Mix" {
				t.Fatalf("listing drifted from the engine state: %+v", playlist)
			}
		}
	}
	if !found {
		t.Fatal("owned playlist missing from the listing")
	}
}

// Two listener sessions like and unlike tracks independently.
func TestLikesAreIndependentBetweenAccounts(t *testing.T) {
	alice := session(t, userAlice, passAlice)
	bob := session(t, userBob, passBob)

	woolID := findTrack(t, alice, "Wool and Neon", "Wool and Neon")["id"].(string)
	tideglassID := findTrack(t, alice, "Tideglass", "Tideglass")["id"].(string)

	like := func(cookie *http.Cookie, trackID string) int {
		resp, body := authedRequest(t, http.MethodPut, "/api/v1/me/likes/"+trackID, cookie, map[string]string{"Origin": allowedOrgn})
		expectStatus(t, resp, http.StatusNoContent, "like", body)
		return resp.StatusCode
	}
	unlike := func(cookie *http.Cookie, trackID string) {
		resp, body := authedRequest(t, http.MethodDelete, "/api/v1/me/likes/"+trackID, cookie, map[string]string{"Origin": allowedOrgn})
		expectStatus(t, resp, http.StatusNoContent, "unlike", body)
	}

	like(alice, woolID)
	like(bob, tideglassID)
	defer unlike(alice, woolID)
	defer unlike(bob, tideglassID)

	readLikes := func(cookie *http.Cookie) []string {
		resp, body := authedRequest(t, http.MethodGet, "/api/v1/me/likes", cookie, nil)
		expectStatus(t, resp, http.StatusOK, "likes list", body)
		var list struct {
			Tracks []trackRef `json:"tracks"`
		}
		if err := json.Unmarshal(body, &list); err != nil {
			t.Fatalf("decoding likes: %v", err)
		}
		titles := make([]string, 0, len(list.Tracks))
		for _, track := range list.Tracks {
			titles = append(titles, track.Title)
		}
		return titles
	}

	aliceTitles := readLikes(alice)
	bobTitles := readLikes(bob)
	if len(aliceTitles) != 1 || aliceTitles[0] != "Wool and Neon" {
		t.Fatalf("alice likes drifted: %v", aliceTitles)
	}
	if len(bobTitles) != 1 || bobTitles[0] != "Tideglass" {
		t.Fatalf("bob likes drifted: %v", bobTitles)
	}

	// Liking an unknown track fails; unliking a never-liked track is a no-op.
	resp, body := authedRequest(t, http.MethodPut, "/api/v1/me/likes/tr-does-not-exist", alice, map[string]string{"Origin": allowedOrgn})
	expectStatus(t, resp, http.StatusNotFound, "like unknown track", body)
	resp, body = authedRequest(t, http.MethodDelete, "/api/v1/me/likes/tr-never-liked", alice, map[string]string{"Origin": allowedOrgn})
	expectStatus(t, resp, http.StatusNoContent, "unlike unknown track", body)
}

// Reports must meet the qualifying threshold, deduplicate by occurrence,
// keep distinct listens separate and stay isolated between accounts.
func TestPlaybackEventThresholdDedupAndIsolation(t *testing.T) {
	alice := session(t, userAlice, passAlice)
	bob := session(t, userBob, passBob)

	woolID := findTrack(t, alice, "Wool and Neon", "Wool and Neon")["id"].(string)
	copperID := findTrack(t, alice, "Copper Kettle", "Copper Kettle")["id"].(string)

	report := func(cookie *http.Cookie, occurrence, trackID string, listenedMs int) (*http.Response, []byte) {
		payload, _ := json.Marshal(map[string]any{
			"occurrenceId": occurrence,
			"trackId":      trackID,
			"listenedMs":   listenedMs,
		})
		return authedJSON(t, http.MethodPost, "/api/v1/playback/events", cookie, payload)
	}

	readHistory := func(cookie *http.Cookie, query string) []map[string]any {
		resp, body := authedRequest(t, http.MethodGet, "/api/v1/me/history"+query, cookie, nil)
		expectStatus(t, resp, http.StatusOK, "history", body)
		var list struct {
			Events []map[string]any `json:"events"`
		}
		if err := json.Unmarshal(body, &list); err != nil {
			t.Fatalf("decoding history: %v", err)
		}
		return list.Events
	}

	occurrence := "7c9e6679-7425-40de-944b-e07fc1f90ae7"

	// Below the 30 second threshold for the 180 second track: refused.
	resp, body := report(alice, occurrence, woolID, 5000)
	expectStatus(t, resp, http.StatusBadRequest, "under-threshold report", body)
	// The 15 second track qualifies at 7500 milliseconds; 7499 does not.
	resp, body = report(alice, "3f2504e0-4f89-41d3-9a0c-0305e82c3301", copperID, 7499)
	expectStatus(t, resp, http.StatusBadRequest, "short-track under-threshold", body)

	// Reports require the allowed origin.
	payload, _ := json.Marshal(map[string]any{"occurrenceId": occurrence, "trackId": woolID, "listenedMs": 31000})
	resp, body = doRequest(t, http.MethodPost, "/api/v1/playback/events", map[string]string{
		"Cookie":       alice.Name + "=" + alice.Value,
		"Content-Type": "application/json",
	}, payload)
	expectStatus(t, resp, http.StatusForbidden, "report without origin", body)

	// A qualifying report records one event.
	resp, body = report(alice, occurrence, woolID, 31000)
	expectStatus(t, resp, http.StatusCreated, "qualifying report", body)
	var event struct {
		OccurrenceID string   `json:"occurrenceId"`
		Track        trackRef `json:"track"`
		ListenedMs   int      `json:"listenedMs"`
	}
	if err := json.Unmarshal(body, &event); err != nil {
		t.Fatalf("decoding event: %v", err)
	}
	if event.Track.ID != woolID || event.ListenedMs != 31000 {
		t.Fatalf("unexpected event payload: %s", string(body))
	}

	// A repeated submission of the same occurrence adds nothing and reports
	// the stored event.
	resp, body = report(alice, occurrence, woolID, 45000)
	expectStatus(t, resp, http.StatusOK, "duplicate report", body)
	var repeated struct {
		ListenedMs int `json:"listenedMs"`
	}
	if err := json.Unmarshal(body, &repeated); err != nil {
		t.Fatal(err)
	}
	if repeated.ListenedMs != 31000 {
		t.Fatalf("duplicate report must return the stored event, got %d", repeated.ListenedMs)
	}
	aliceEvents := readHistory(alice, "")
	occurrences := map[string]bool{}
	for _, entry := range aliceEvents {
		occurrences[entry["occurrenceId"].(string)] = true
	}
	if !occurrences[occurrence] {
		t.Fatal("qualifying event missing from history")
	}

	// A distinct occurrence is a distinct event.
	resp, body = report(alice, "9b0f8a7c-1234-4cde-8a1b-99887b1560ac", woolID, 31500)
	expectStatus(t, resp, http.StatusCreated, "distinct occurrence", body)

	// A short-track report at its own threshold qualifies.
	resp, body = report(alice, "5f0ad6a8-9a65-4f7f-a1f6-85e5f4022f11", copperID, 7600)
	expectStatus(t, resp, http.StatusCreated, "short-track qualifying report", body)

	// History is isolated between accounts: bob sees none of alice's events.
	bobEvents := readHistory(bob, "")
	for _, entry := range bobEvents {
		id := entry["occurrenceId"].(string)
		if id == occurrence || id == "9b0f8a7c-1234-4cde-8a1b-99887b1560ac" || id == "5f0ad6a8-9a65-4f7f-a1f6-85e5f4022f11" {
			t.Fatalf("alice's event %s leaked into bob's history", id)
		}
	}

	// Paging bounds the listing and offsets continue it.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me/history?limit=1&offset=0", alice, nil)
	expectStatus(t, resp, http.StatusOK, "history page", body)
	var page struct {
		Events []map[string]any `json:"events"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Events) != 1 {
		t.Fatalf("expected one event per page, got %d", len(page.Events))
	}
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me/history?limit=1&offset=1", alice, nil)
	expectStatus(t, resp, http.StatusOK, "history offset page", body)
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Events) != 1 || page.Events[0]["occurrenceId"].(string) == aliceEvents[0]["occurrenceId"].(string) {
		t.Fatalf("offset page must continue the listing: %s", string(body))
	}

	// Unauthenticated reads fail like any other protected endpoint.
	resp, body = doRequest(t, http.MethodGet, "/api/v1/me/history", nil, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "unauthenticated history", body)
}
