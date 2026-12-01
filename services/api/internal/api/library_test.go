package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/history"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/ratelimit"
)

// libraryStubState is the mutable engine state the library stub serves.
type libraryStubState struct {
	playlists map[string]*stubPlaylist
	liked     map[string]bool
}

func (s *libraryStubState) mutateAll() {
	for _, playlist := range s.playlists {
		playlist.changed = time.Now()
	}
}

type stubPlaylist struct {
	id      string
	name    string
	owner   string
	changed time.Time
	entries []string
}

// stubSongCatalog is the set of engine track identifiers the stub resolves.
var stubSongCatalog = map[string]map[string]any{
	"nd-t1": {
		"id": "nd-t1", "title": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh",
		"album": "Tideglass", "albumId": "nd-tideglass", "track": 1, "discNumber": 1, "year": 2026, "duration": 72,
	},
	"nd-t2": {
		"id": "nd-t2", "title": "Low Water Light", "artist": "Kesh Harbor", "artistId": "nd-kesh",
		"album": "Tideglass", "albumId": "nd-tideglass", "track": 2, "discNumber": 1, "year": 2026, "duration": 18,
	},
}

func stubSongPayload(id string) map[string]any {
	if song, ok := stubSongCatalog[id]; ok {
		return song
	}
	return map[string]any{
		"id": id, "title": "Missing", "artist": "Unknown", "album": "Unknown",
		"albumId": "nd-missing", "track": 1, "duration": 10,
	}
}

func songList(ids []string) []map[string]any {
	songs := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		if song, ok := stubSongCatalog[id]; ok {
			songs = append(songs, song)
		}
	}
	return songs
}

// newLibraryStub serves a stateful engine for playlist, like and song
// lookups, mirroring the verified engine behaviors: replacements drop
// unknown identifiers, foreign playlists fail data-not-found, and every
// mutation advances the change marker.
func newLibraryStub(t *testing.T) (*subsonicStub, *libraryStubState) {
	t.Helper()
	state := &libraryStubState{
		playlists: map[string]*stubPlaylist{},
		liked:     map[string]bool{},
	}
	stub := &subsonicStub{}
	stub.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stub.identity = r.Header.Get("Remote-User")
		if stub.failWith != 0 {
			writeSubsonicError(w, stub.failWith)
			return
		}
		switch r.URL.Path {
		case "/rest/createPlaylist":
			id := r.URL.Query().Get("playlistId")
			name := r.URL.Query().Get("name")
			if id == "" {
				newID := "nd-pl-" + strings.ReplaceAll(name, " ", "")
				entry := &stubPlaylist{id: newID, name: name, owner: stub.identity, changed: time.Now()}
				state.playlists[newID] = entry
				writeSubsonicPayload(w, "playlist", map[string]any{
					"id": newID, "name": name, "songCount": 0, "duration": 0, "owner": stub.identity,
					"created": entry.changed.Format(time.RFC3339Nano),
					"changed": entry.changed.Format(time.RFC3339Nano),
				})
				return
			}
			playlist, ok := state.playlists[id]
			if !ok || playlist.owner != stub.identity {
				writeSubsonicError(w, 70)
				return
			}
			// The engine drops unrecognized identifiers, mirroring the wipe
			// hazard the handler must guard against.
			playlist.entries = nil
			for _, songID := range r.URL.Query()["songId"] {
				if _, known := stubSongCatalog[songID]; known {
					playlist.entries = append(playlist.entries, songID)
				}
			}
			state.mutateAll()
			writeSubsonicPayload(w, "playlist", map[string]any{
				"id": playlist.id, "name": playlist.name, "songCount": len(playlist.entries),
			})
		case "/rest/getPlaylist":
			playlist, ok := state.playlists[r.URL.Query().Get("id")]
			if !ok || playlist.owner != stub.identity {
				writeSubsonicError(w, 70)
				return
			}
			writeSubsonicPayload(w, "playlist", map[string]any{
				"id": playlist.id, "name": playlist.name, "songCount": len(playlist.entries),
				"duration": 90, "owner": playlist.owner,
				"created": playlist.changed.Format(time.RFC3339Nano),
				"changed": playlist.changed.Format(time.RFC3339Nano),
				"entry":   songList(playlist.entries),
			})
		case "/rest/getPlaylists":
			playlists := []map[string]any{}
			for _, playlist := range state.playlists {
				if playlist.owner != stub.identity {
					continue
				}
				playlists = append(playlists, map[string]any{
					"id": playlist.id, "name": playlist.name, "songCount": len(playlist.entries),
					"owner": playlist.owner, "changed": playlist.changed.Format(time.RFC3339Nano),
				})
			}
			writeSubsonicPayload(w, "playlists", map[string]any{"playlist": playlists})
		case "/rest/updatePlaylist":
			playlist, ok := state.playlists[r.URL.Query().Get("playlistId")]
			if !ok || playlist.owner != stub.identity {
				writeSubsonicError(w, 70)
				return
			}
			if name := r.URL.Query().Get("name"); name != "" {
				playlist.name = name
			}
			state.mutateAll()
			writeSubsonicPayload(w, "ignored", map[string]any{})
		case "/rest/deletePlaylist":
			playlist, ok := state.playlists[r.URL.Query().Get("id")]
			if !ok || playlist.owner != stub.identity {
				writeSubsonicError(w, 70)
				return
			}
			delete(state.playlists, playlist.id)
			writeSubsonicPayload(w, "ignored", map[string]any{})
		case "/rest/getStarred2":
			songs := []map[string]any{}
			for id := range state.liked {
				if song, ok := stubSongCatalog[id]; ok {
					songs = append(songs, song)
				}
			}
			writeSubsonicPayload(w, "starred2", map[string]any{"song": songs})
		case "/rest/star":
			if _, known := stubSongCatalog[r.URL.Query().Get("id")]; known {
				state.liked[r.URL.Query().Get("id")] = true
			}
			writeSubsonicPayload(w, "ignored", map[string]any{})
		case "/rest/unstar":
			delete(state.liked, r.URL.Query().Get("id"))
			writeSubsonicPayload(w, "ignored", map[string]any{})
		case "/rest/getSong":
			id := r.URL.Query().Get("id")
			if _, known := stubSongCatalog[id]; !known {
				writeSubsonicError(w, 70)
				return
			}
			writeSubsonicPayload(w, "song", stubSongCatalog[id])
		default:
			writeSubsonicError(w, 0)
		}
	}))
	t.Cleanup(stub.server.Close)

	nav, err := navidrome.NewClient(stub.server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	stub.navClient = nav
	return stub, state
}

// stubHistoryStore records play events in memory.
type stubHistoryStore struct {
	events map[string]history.Event
}

func newStubHistoryStore() *stubHistoryStore {
	return &stubHistoryStore{events: map[string]history.Event{}}
}

func (s *stubHistoryStore) Record(_ context.Context, userID string, in history.RecordInput) (history.Event, bool, error) {
	key := userID + "/" + in.OccurrenceID
	if existing, ok := s.events[key]; ok {
		return existing, false, nil
	}
	event := history.Event{
		OccurrenceID: in.OccurrenceID,
		OccurredAt:   time.Now().UTC(),
		Track:        in.Snapshot,
		ListenedMs:   in.ListenedMs,
	}
	s.events[key] = event
	return event, true, nil
}

func (s *stubHistoryStore) List(_ context.Context, userID string, limit, offset int) ([]history.Event, error) {
	events := make([]history.Event, 0, len(s.events))
	for key, event := range s.events {
		if strings.HasPrefix(key, userID+"/") {
			events = append(events, event)
		}
	}
	if offset >= len(events) {
		return []history.Event{}, nil
	}
	events = events[offset:]
	if len(events) > limit {
		events = events[:limit]
	}
	return events, nil
}

func libraryHandler(t *testing.T, stub *subsonicStub, historyStore HistoryStore) (*Handler, string) {
	t.Helper()
	cfg := testConfig()
	cfg.AllowedOrigins = []string{libraryTestOrigin}
	store := newStubStore(fixtureUsers())
	token, err := store.CreateSessionForState(context.Background(), fixtureAliceID.String(), 1)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		cfg:           cfg,
		store:         store,
		admin:         newStubAccounts(fixtureUsers(), nil),
		nav:           stub.navClient,
		limiter:       ratelimit.New(1000, time.Minute),
		redeemLimiter: ratelimit.New(1000, time.Minute),
		inviteLimiter: ratelimit.New(1000, time.Minute),
		media:         newMediaProxy(stub.navClient, cfg, testLogger()),
		artwork:       newArtworkProxy(stub.navClient, cfg, testLogger()),
		history:       historyStore,
		meta:          newStubPlaylistMeta(),
		playlistEdits: newPlaylistEditLocks(),
		logger:        testLogger(),
	}
	return h, token
}

// libraryTestOrigin satisfies the mutation origin check in handler tests.
const libraryTestOrigin = "http://localhost:18080"

func trackOpaqueID(raw string) string {
	return "tr-" + base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func playlistOpaqueID(raw string) string {
	return "pl-" + base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func libraryRequest(t *testing.T, h *Handler, token, method, target string, body string) *httptest.ResponseRecorder {
	t.Helper()
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, target, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	} else {
		r = httptest.NewRequest(method, target, nil)
	}
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	r.Header.Set("Origin", libraryTestOrigin)
	rec := httptest.NewRecorder()
	serveLibraryRoute(h, rec, r)
	return rec
}

func serveLibraryRoute(h *Handler, rec *httptest.ResponseRecorder, r *http.Request) {
	path := r.URL.Path
	switch {
	case path == "/api/v1/playlists" && r.Method == http.MethodGet:
		h.ListPlaylists(rec, r)
	case path == "/api/v1/playlists" && r.Method == http.MethodPost:
		h.CreatePlaylist(rec, r)
	case strings.HasPrefix(path, "/api/v1/playlists/") && strings.HasSuffix(path, "/tracks") && r.Method == http.MethodPut:
		id := genapiOpaquePlaylist(strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/playlists/"), "/tracks"))
		h.SetPlaylistTracks(rec, r, id)
	case strings.HasPrefix(path, "/api/v1/playlists/") && strings.HasSuffix(path, "/organization") && r.Method == http.MethodPut:
		id := genapiOpaquePlaylist(strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/playlists/"), "/organization"))
		h.UpdatePlaylistOrganization(rec, r, id)
	case path == "/api/v1/playlists/tag-filter" && r.Method == http.MethodPost:
		h.FilterPlaylistsByTag(rec, r)
	case strings.HasPrefix(path, "/api/v1/playlists/") && r.Method == http.MethodGet:
		h.GetPlaylist(rec, r, genapiOpaquePlaylist(strings.TrimPrefix(path, "/api/v1/playlists/")))
	case strings.HasPrefix(path, "/api/v1/playlists/") && r.Method == http.MethodPatch:
		h.RenamePlaylist(rec, r, genapiOpaquePlaylist(strings.TrimPrefix(path, "/api/v1/playlists/")))
	case strings.HasPrefix(path, "/api/v1/playlists/") && r.Method == http.MethodDelete:
		h.DeletePlaylist(rec, r, genapiOpaquePlaylist(strings.TrimPrefix(path, "/api/v1/playlists/")))
	case path == "/api/v1/me/likes" && r.Method == http.MethodGet:
		h.ListLikedTracks(rec, r)
	case strings.HasPrefix(path, "/api/v1/me/likes/") && r.Method == http.MethodPut:
		h.LikeTrack(rec, r, genapiOpaqueTrack(strings.TrimPrefix(path, "/api/v1/me/likes/")))
	case strings.HasPrefix(path, "/api/v1/me/likes/") && r.Method == http.MethodDelete:
		h.UnlikeTrack(rec, r, genapiOpaqueTrack(strings.TrimPrefix(path, "/api/v1/me/likes/")))
	case path == "/api/v1/me/history" && r.Method == http.MethodGet:
		h.ListMyHistory(rec, r, genapi.ListMyHistoryParams{})
	case path == "/api/v1/playback/events" && r.Method == http.MethodPost:
		h.RecordPlaybackEvent(rec, r)
	}
}

func decodeLibrary[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var payload T
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("undecodable response %d: %v: %s", rec.Code, err, rec.Body.String())
	}
	return payload
}

func occurrenceID(index int) string {
	return fmt.Sprintf("00000000-0000-0000-0000-%012d", index)
}

func TestPlaylistLifecycleKeepsDuplicatesAndOrder(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Road Mix"}`))
	if created.Id == "" || created.TrackCount != 0 || created.Name != "Road Mix" {
		t.Fatalf("unexpected created playlist: %+v", created)
	}

	ids := []string{trackOpaqueID("nd-t1"), trackOpaqueID("nd-t2"), trackOpaqueID("nd-t1")}
	body := `{"trackIds":["` + strings.Join(ids, `","`) + `"],"revision":"` + created.Revision + `"}`
	updated := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", body))
	if updated.TrackCount != 3 {
		t.Fatalf("expected 3 entries with the duplicate kept, got %d", updated.TrackCount)
	}
	if updated.Tracks[0].Id != updated.Tracks[2].Id {
		t.Fatalf("duplicate occurrences must stay distinct entries: %+v", updated.Tracks)
	}
	if updated.Tracks[0].Title != "Tideglass" {
		t.Fatalf("unexpected first entry: %+v", updated.Tracks[0])
	}

	// Reorder: the duplicate moves, the count stays.
	body = `{"trackIds":["` + strings.Join([]string{ids[2], ids[1], ids[0]}, `","`) + `"],"revision":"` + updated.Revision + `"}`
	updated = decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", body))
	if updated.TrackCount != 3 || updated.Tracks[2].Title != "Tideglass" {
		t.Fatalf("unexpected order after reorder: %+v", updated.Tracks)
	}
	if !strings.HasPrefix(string(updated.Id), "pl-") {
		t.Fatalf("playlist ids must keep the pl- prefix: %q", updated.Id)
	}
	// An explicit empty list is a valid edit: it removes every entry.
	updated = decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", `{"trackIds":[],"revision":"`+updated.Revision+`"}`))
	if updated.TrackCount != 0 {
		t.Fatalf("empty replacement must clear the playlist, got %d", updated.TrackCount)
	}

	// An omitted or null trackIds field must never clear the playlist.
	restored := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", `{"trackIds":["`+ids[0]+`"],"revision":"`+updated.Revision+`"}`))
	for _, rawBody := range []string{
		`{"revision":"` + restored.Revision + `"}`,
		`{"trackIds":null,"revision":"` + restored.Revision + `"}`,
	} {
		rec := libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", rawBody)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("omitted or null trackIds must fail with 400, got %d", rec.Code)
		}
		current := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(created.Id), ""))
		if current.TrackCount != 1 {
			t.Fatalf("a rejected body must not change the playlist, got %d entries", current.TrackCount)
		}
	}
}

func TestPlaylistRenameAndEditsRequireRevision(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Needs Revision"}`))

	rec := libraryRequest(t, h, token, http.MethodPatch, "/api/v1/playlists/"+string(created.Id), `{"name":"No Revision"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("rename without revision must fail with 400, got %d", rec.Code)
	}
	rec = libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", `{"trackIds":[]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("replacement without revision must fail with 400, got %d", rec.Code)
	}
	current := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(created.Id), ""))
	if current.Name != "Needs Revision" || current.TrackCount != 0 {
		t.Fatalf("rejected edits must not change the playlist: %+v", current)
	}
}

func TestPlaylistUnknownTrackFailsWithoutStateChange(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Guarded"}`))
	updated := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", `{"trackIds":["`+trackOpaqueID("nd-t1")+`"],"revision":"`+created.Revision+`"}`))

	rec := libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", `{"trackIds":["`+trackOpaqueID("bogus")+`"],"revision":"`+updated.Revision+`"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for an unknown track, got %d", rec.Code)
	}
	// The engine would empty the playlist on the bogus identifier, so the
	// guard must have refused before any replacement call.
	current := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(created.Id), ""))
	if current.TrackCount != 1 {
		t.Fatalf("playlist must be unchanged after the failed edit, got %d entries", current.TrackCount)
	}
}

func TestPlaylistRenameRevisionConflict(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Stale"}`))
	staleRevision := created.Revision

	renamed := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPatch, "/api/v1/playlists/"+string(created.Id), `{"name":"Renamed","revision":"`+staleRevision+`"}`))
	if renamed.Name != "Renamed" {
		t.Fatalf("rename failed: %+v", renamed)
	}
	rec := libraryRequest(t, h, token, http.MethodPatch, "/api/v1/playlists/"+string(created.Id), `{"name":"Overwrite","revision":"`+staleRevision+`"}`)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for a stale revision, got %d", rec.Code)
	}
	current := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(created.Id), ""))
	if current.Name != "Renamed" {
		t.Fatalf("a stale edit must not change the name, got %q", current.Name)
	}
}

func TestPlaylistForeignOwnerIsInvisible(t *testing.T) {
	stub, state := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Mine"}`))
	// The engine now reports the playlist as owned by another identity, as
	// a foreign owner would see it.
	encoded := strings.TrimPrefix(string(created.Id), "pl-")
	rawID, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	state.playlists[string(rawID)].owner = "bob"

	for _, request := range []struct{ method, target, body string }{
		{http.MethodGet, "/api/v1/playlists/" + string(created.Id), ""},
		{http.MethodPatch, "/api/v1/playlists/" + string(created.Id), `{"name":"Hijack","revision":"stale"}`},
		{http.MethodPut, "/api/v1/playlists/" + string(created.Id) + "/tracks", `{"trackIds":[],"revision":"stale"}`},
		{http.MethodDelete, "/api/v1/playlists/" + string(created.Id), ""},
	} {
		rec := libraryRequest(t, h, token, request.method, request.target, request.body)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s %s: a foreign playlist must fail with 404, got %d", request.method, request.target, rec.Code)
		}
	}
	list := decodeLibrary[genapi.PlaylistList](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists", ""))
	if len(list.Playlists) != 0 {
		t.Fatalf("foreign playlists must not be listed, got %d", len(list.Playlists))
	}
}

func TestPlaylistDeleteAndUnknownPlaylist(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Gone"}`))
	rec := libraryRequest(t, h, token, http.MethodDelete, "/api/v1/playlists/"+string(created.Id), "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 on delete, got %d", rec.Code)
	}
	rec = libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(created.Id), "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("deleted playlist must be unknown, got %d", rec.Code)
	}
	unknown := libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+playlistOpaqueID("does-not-exist"), "")
	if unknown.Code != http.StatusNotFound {
		t.Fatalf("unknown playlist must fail with 404, got %d", unknown.Code)
	}
	malformed := libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/zz-malformed", "")
	if malformed.Code != http.StatusNotFound {
		t.Fatalf("malformed playlist id must fail with 404, got %d", malformed.Code)
	}
}

func TestLikesLifecycleAndUnknownTrack(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	rec := libraryRequest(t, h, token, http.MethodPut, "/api/v1/me/likes/"+trackOpaqueID("nd-t1"), "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 on like, got %d", rec.Code)
	}
	list := decodeLibrary[genapi.LikeList](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/me/likes", ""))
	if len(list.Tracks) != 1 || list.Tracks[0].Title != "Tideglass" {
		t.Fatalf("unexpected liked list: %+v", list.Tracks)
	}

	rec = libraryRequest(t, h, token, http.MethodPut, "/api/v1/me/likes/"+trackOpaqueID("missing"), "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("liking an unknown track must fail with 404, got %d", rec.Code)
	}

	rec = libraryRequest(t, h, token, http.MethodDelete, "/api/v1/me/likes/"+trackOpaqueID("nd-t1"), "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 on unlike, got %d", rec.Code)
	}
	rec = libraryRequest(t, h, token, http.MethodDelete, "/api/v1/me/likes/"+trackOpaqueID("never-liked"), "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("unliking a track that is not liked must be a no-op 204, got %d", rec.Code)
	}
	list = decodeLibrary[genapi.LikeList](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/me/likes", ""))
	if len(list.Tracks) != 0 {
		t.Fatalf("expected an empty liked list, got %d", len(list.Tracks))
	}
}

func TestPlaybackEventThresholdAndDedup(t *testing.T) {
	stub, _ := newLibraryStub(t)
	store := newStubHistoryStore()
	h, token := libraryHandler(t, stub, store)

	aliceID := fixtureAliceID.String()
	post := func(index int, trackID string, listenedMs int) *httptest.ResponseRecorder {
		body := `{"accountId":"` + aliceID + `","occurrenceId":"` + occurrenceID(index) + `","trackId":"` + trackID + `","listenedMs":` + strconv.Itoa(listenedMs) + `}`
		return libraryRequest(t, h, token, http.MethodPost, "/api/v1/playback/events", body)
	}
	postRaw := func(rawBody string) *httptest.ResponseRecorder {
		return libraryRequest(t, h, token, http.MethodPost, "/api/v1/playback/events", rawBody)
	}

	// An omitted or zero occurrence identifier is rejected before any
	// upstream call or storage.
	if rec := postRaw(`{"accountId":"` + aliceID + `","trackId":"` + trackOpaqueID("nd-t1") + `","listenedMs":30000}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("omitted occurrence identifier must fail with 400, got %d", rec.Code)
	}
	if rec := postRaw(`{"accountId":"` + aliceID + `","occurrenceId":"00000000-0000-0000-0000-000000000000","trackId":"` + trackOpaqueID("nd-t1") + `","listenedMs":30000}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("zero occurrence identifier must fail with 400, got %d", rec.Code)
	}
	if rec := postRaw(`{"occurrenceId":"` + occurrenceID(50) + `","trackId":"` + trackOpaqueID("nd-t1") + `","listenedMs":30000}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("omitted account must fail with 400, got %d", rec.Code)
	}
	if rec := postRaw(`{"accountId":"00000000-0000-0000-0000-000000000099","occurrenceId":"` + occurrenceID(50) + `","trackId":"` + trackOpaqueID("nd-t1") + `","listenedMs":30000}`); rec.Code != http.StatusForbidden {
		t.Fatalf("a mismatched account must fail with 403, got %d", rec.Code)
	}
	if len(store.events) != 0 {
		t.Fatalf("rejected reports must store nothing, got %d", len(store.events))
	}

	// The 72 second track qualifies at 30 seconds; below that is refused.
	if rec := post(1, trackOpaqueID("nd-t1"), 29999); rec.Code != http.StatusBadRequest {
		t.Fatalf("under-threshold report must fail with 400, got %d", rec.Code)
	}
	if len(store.events) != 0 {
		t.Fatalf("a refused report must store nothing, got %d", len(store.events))
	}
	rec := post(1, trackOpaqueID("nd-t1"), 30000)
	if rec.Code != http.StatusCreated {
		t.Fatalf("qualifying report must be 201, got %d: %s", rec.Code, rec.Body.String())
	}
	event := decodeLibrary[genapi.PlaybackEvent](t, rec)
	if event.Track.Title != "Tideglass" || event.Track.DurationMs != 72000 {
		t.Fatalf("unexpected event payload: %+v", event)
	}

	// The same occurrence identifier stores nothing and reports the stored
	// event, even with a different listenedMs.
	rec = post(1, trackOpaqueID("nd-t1"), 45000)
	if rec.Code != http.StatusOK {
		t.Fatalf("duplicate report must be 200, got %d", rec.Code)
	}
	repeated := decodeLibrary[genapi.PlaybackEvent](t, rec)
	if repeated.ListenedMs != 30000 || !repeated.OccurredAt.Equal(event.OccurredAt) {
		t.Fatalf("duplicate report must return the stored event: %+v", repeated)
	}
	if len(store.events) != 1 {
		t.Fatalf("duplicate report must not store a second event, got %d", len(store.events))
	}

	// A distinct occurrence of the same track is a distinct event.
	if rec := post(2, trackOpaqueID("nd-t1"), 30000); rec.Code != http.StatusCreated {
		t.Fatalf("distinct occurrence must be 201, got %d", rec.Code)
	}
	if len(store.events) != 2 {
		t.Fatalf("distinct occurrences must stay separate events, got %d", len(store.events))
	}

	// An 18 second track qualifies at 9 seconds.
	if rec := post(3, trackOpaqueID("nd-t2"), 8999); rec.Code != http.StatusBadRequest {
		t.Fatalf("short-track under-threshold must fail, got %d", rec.Code)
	}
	if rec := post(3, trackOpaqueID("nd-t2"), 9000); rec.Code != http.StatusCreated {
		t.Fatalf("short-track qualifying report must be 201, got %d", rec.Code)
	}

	// Unknown tracks are refused before any storage.
	if rec := post(4, trackOpaqueID("missing"), 30000); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown track must fail with 404, got %d", rec.Code)
	}

	// Impossible playback time is refused.
	if rec := post(5, trackOpaqueID("nd-t2"), 999999); rec.Code != http.StatusBadRequest {
		t.Fatalf("over-duration report must fail with 400, got %d", rec.Code)
	}

	// Reports require the allowed origin.
	body := `{"occurrenceId":"` + occurrenceID(6) + `","trackId":"` + trackOpaqueID("nd-t1") + `","listenedMs":30000}`
	r := httptest.NewRequest(http.MethodPost, "/api/v1/playback/events", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	rec2 := httptest.NewRecorder()
	h.RecordPlaybackEvent(rec2, r)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("a report without Origin must fail with 403, got %d", rec2.Code)
	}
}

func TestHistoryListingIsScopedAndBounded(t *testing.T) {
	stub, _ := newLibraryStub(t)
	store := newStubHistoryStore()
	h, token := libraryHandler(t, stub, store)

	aliceID := fixtureAliceID.String()
	for i := 0; i < 3; i++ {
		_, _, err := store.Record(context.Background(), aliceID, history.RecordInput{
			OccurrenceID: occurrenceID(10 + i),
			Snapshot: history.Snapshot{
				TrackID:    trackOpaqueID("nd-t1"),
				Title:      "Tideglass",
				Artist:     "Kesh Harbor",
				Album:      "Tideglass",
				DurationMs: 72000,
			},
			ListenedMs: 30000 + i,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	// Another account's event must not leak into the listing.
	_, _, _ = store.Record(context.Background(), "other-user", history.RecordInput{
		OccurrenceID: occurrenceID(99),
		Snapshot:     history.Snapshot{TrackID: trackOpaqueID("nd-t1"), Title: "Foreign", Album: "X", Artist: "Y", DurationMs: 72000},
		ListenedMs:   30000,
	})

	list := decodeLibrary[genapi.HistoryResponse](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/me/history", ""))
	if len(list.Events) != 3 {
		t.Fatalf("expected 3 own events, got %d", len(list.Events))
	}
	for _, event := range list.Events {
		if event.Track.Title == "Foreign" {
			t.Fatal("another account's history leaked into the listing")
		}
		if event.Track.Id != trackOpaqueID("nd-t1") {
			t.Fatalf("history rows must keep the opaque track reference: %+v", event.Track)
		}
	}

	// Direct handler invocation with explicit params, since the test route
	// helper does not parse query strings.
	limit, offset := 2, 1
	r := httptest.NewRequest(http.MethodGet, "/api/v1/me/history", nil)
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	rec := httptest.NewRecorder()
	h.ListMyHistory(rec, r, genapi.ListMyHistoryParams{Limit: &limit, Offset: &offset})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for the second page, got %d", rec.Code)
	}
	list = decodeLibrary[genapi.HistoryResponse](t, rec)
	if len(list.Events) != 2 {
		t.Fatalf("expected the second page of 2 events, got %d", len(list.Events))
	}
}

func genapiOpaquePlaylist(raw string) genapi.OpaquePlaylistId {
	return genapi.OpaquePlaylistId(raw)
}

func genapiOpaqueTrack(raw string) genapi.LikeTrackId {
	return genapi.LikeTrackId(raw)
}

// Two writers presenting the same observed revision must produce exactly
// one accepted edit and one conflict, with the winner's contents
// preserved. The per-playlist lock makes this deterministic regardless of
// goroutine scheduling.
func TestPlaylistConcurrentEditsWithSameRevisionYieldOneWinner(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Race"}`))
	observed := created.Revision

	type editResult struct {
		status int
		name   string
	}
	results := make(chan editResult, 2)
	edits := []string{"Winner A", "Winner B"}
	for _, name := range edits {
		go func(name string) {
			body := `{"name":"` + name + `","revision":"` + observed + `"}`
			rec := libraryRequest(t, h, token, http.MethodPatch, "/api/v1/playlists/"+string(created.Id), body)
			results <- editResult{status: rec.Code, name: name}
		}(name)
	}

	accepted := 0
	conflicts := 0
	winner := ""
	for range 2 {
		result := <-results
		switch result.status {
		case http.StatusOK:
			accepted++
			winner = result.name
		case http.StatusConflict:
			conflicts++
		default:
			t.Fatalf("unexpected edit status %d for %s", result.status, result.name)
		}
	}
	if accepted != 1 || conflicts != 1 {
		t.Fatalf("expected exactly one accepted edit and one conflict, got %d accepted and %d conflicts", accepted, conflicts)
	}
	current := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(created.Id), ""))
	if current.Name != winner {
		t.Fatalf("the playlist must carry the winner's contents, got %q want %q", current.Name, winner)
	}
}
