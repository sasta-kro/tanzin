package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/ratelimit"
	"time"
)

// subsonicStub serves canned Subsonic payloads for the catalog handlers and
// records the identity header it received.
type subsonicStub struct {
	server    *httptest.Server
	navClient *navidrome.Client
	identity  string
	// failWith makes every metadata endpoint answer with a Subsonic error.
	failWith int
}

func newSubsonicStub(t *testing.T) *subsonicStub {
	t.Helper()
	stub := &subsonicStub{}
	stub.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stub.identity = r.Header.Get("Remote-User")
		if stub.failWith != 0 {
			writeSubsonicError(w, stub.failWith)
			return
		}
		switch r.URL.Path {
		case "/rest/getArtists":
			writeSubsonicPayload(w, "artists", map[string]any{
				"index": []map[string]any{
					{"name": "H", "artist": []map[string]any{
						{"id": "nd-hana", "name": "Hana Ferro", "albumCount": 1},
					}},
					{"name": "K", "artist": []map[string]any{
						{"id": "nd-kesh", "name": "Kesh Harbor", "albumCount": 1},
						{"id": "nd-kestrel", "name": "Kestrel Room", "albumCount": 2},
					}},
				},
			})
		case "/rest/getArtist":
			writeSubsonicPayload(w, "artist", map[string]any{
				"id": "nd-kesh", "name": "Kesh Harbor", "albumCount": 1,
				"album": []map[string]any{
					{"id": "nd-tideglass", "name": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh", "year": 2026, "songCount": 4, "duration": 126},
				},
			})
		case "/rest/getAlbumList2":
			writeSubsonicPayload(w, "albumList2", map[string]any{
				"album": []map[string]any{
					{"id": "nd-tideglass", "name": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh", "year": 2026, "songCount": 4, "duration": 126},
					{"id": "nd-wool", "name": "Wool and Neon", "artist": "Hana Ferro", "artistId": "nd-hana", "year": 2025, "songCount": 3, "duration": 210},
				},
			})
		case "/rest/getAlbum":
			writeSubsonicPayload(w, "album", map[string]any{
				"id": "nd-tideglass", "name": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh", "year": 2026,
				"song": []map[string]any{
					{"id": "nd-t1", "title": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh", "album": "Tideglass", "albumId": "nd-tideglass", "track": 1, "discNumber": 1, "year": 2026, "duration": 72},
					{"id": "nd-t2", "title": "Low Water Light", "artist": "Kesh Harbor", "artistId": "nd-kesh", "album": "Tideglass", "albumId": "nd-tideglass", "track": 2, "discNumber": 1, "year": 2026, "duration": 18},
				},
			})
		case "/rest/getSong":
			writeSubsonicPayload(w, "song", map[string]any{
				"id": "nd-t1", "title": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh",
				"album": "Tideglass", "albumId": "nd-tideglass", "track": 1, "discNumber": 1, "year": 2026, "duration": 72,
			})
		case "/rest/getCoverArt":
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10})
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
	return stub
}

func writeSubsonicPayload(w http.ResponseWriter, key string, payload map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"subsonic-response": map[string]any{"status": "ok", key: payload},
	})
}

func writeSubsonicError(w http.ResponseWriter, code int) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"subsonic-response": map[string]any{
			"status": "failed",
			"error":  map[string]any{"code": code, "message": "stub"},
		},
	})
}

// catalogHandler wires a handler against a canned Subsonic stub with one
// active session for alice, returned alongside the session token.
func catalogHandler(t *testing.T, stub *subsonicStub) (*Handler, string) {
	t.Helper()
	cfg := testConfig()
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
		logger:        testLogger(),
	}
	return h, token
}

func catalogRequest(t *testing.T, h *Handler, token, method, target string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, target, nil)
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	rec := httptest.NewRecorder()
	serveCatalogRoute(h, rec, r)
	return rec
}

// serveCatalogRoute dispatches through the handler methods with the path's
// final segment as the identifier.
func serveCatalogRoute(h *Handler, rec *httptest.ResponseRecorder, r *http.Request) {
	path := r.URL.Path
	switch {
	case strings.HasPrefix(path, "/api/v1/artists/") && r.Method == http.MethodGet:
		h.GetArtist(rec, r, genapi.OpaqueArtistId(strings.TrimPrefix(path, "/api/v1/artists/")))
	case path == "/api/v1/artists" && r.Method == http.MethodGet:
		h.ListArtists(rec, r, genapi.ListArtistsParams{})
	case strings.HasPrefix(path, "/api/v1/albums/") && r.Method == http.MethodGet:
		h.GetAlbum(rec, r, genapi.OpaqueAlbumId(strings.TrimPrefix(path, "/api/v1/albums/")))
	case path == "/api/v1/albums" && r.Method == http.MethodGet:
		h.ListAlbums(rec, r, genapi.ListAlbumsParams{})
	case strings.HasPrefix(path, "/api/v1/tracks/") && r.Method == http.MethodGet:
		h.GetTrack(rec, r, genapi.OpaqueTrackId(strings.TrimPrefix(path, "/api/v1/tracks/")))
	case strings.HasPrefix(path, "/api/v1/media/artwork/") && r.Method == http.MethodGet:
		h.GetArtwork(rec, r, genapi.OpaqueArtworkId(strings.TrimPrefix(path, "/api/v1/media/artwork/")), genapi.GetArtworkParams{})
	}
}

func TestCatalogArtistsAreBoundedAndMapped(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	// The stub's three artists span two index sections; flattening precedes
	// any truncation, so the unbounded request returns all of them.
	rec := catalogRequest(t, h, token, http.MethodGet, "/api/v1/artists")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var full genapi.ArtistList
	if err := json.Unmarshal(rec.Body.Bytes(), &full); err != nil {
		t.Fatal(err)
	}
	if len(full.Artists) != 3 {
		t.Fatalf("expected all 3 artists, got %d", len(full.Artists))
	}
	if full.Artists[0].Name != "Hana Ferro" || full.Artists[0].Id == "" {
		t.Fatalf("unexpected first artist: %+v", full.Artists[0])
	}
	if kind, raw, err := navidrome.DecodeOpaqueID(string(full.Artists[0].Id)); err != nil || kind != navidrome.KindArtist {
		t.Fatalf("artist id must decode as an artist opaque id, got kind=%q raw=%q err=%v", kind, raw, err)
	}
}

func TestCatalogLimitClampsToBound(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	limit := 5000
	r := httptest.NewRequest(http.MethodGet, "/api/v1/artists?limit=5000", nil)
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	rec := httptest.NewRecorder()
	h.ListArtists(rec, r, genapi.ListArtistsParams{Limit: &limit})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected clamped 200, got %d", rec.Code)
	}
	if stub.identity != "alice" {
		t.Fatalf("catalog reads must carry the mapped identity upstream, got %q", stub.identity)
	}

	negative := -1
	rec = httptest.NewRecorder()
	negativeReq := httptest.NewRequest(http.MethodGet, "/api/v1/artists?limit=-1", nil)
	negativeReq.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	h.ListArtists(rec, negativeReq, genapi.ListArtistsParams{Limit: &negative})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for negative limit, got %d", rec.Code)
	}
}

func TestCatalogAlbumDetailMapsTracks(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	albumID := navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-tideglass")
	rec := catalogRequest(t, h, token, http.MethodGet, "/api/v1/albums/"+albumID)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var detail genapi.AlbumDetail
	if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if detail.Name != "Tideglass" || len(detail.Tracks) != 2 {
		t.Fatalf("unexpected album detail: %+v", detail)
	}
	first := detail.Tracks[0]
	if first.Title != "Tideglass" || first.TrackNumber == nil || *first.TrackNumber != 1 || first.DurationMs != 72000 {
		t.Fatalf("unexpected first track mapping: %+v", first)
	}
	if first.AlbumId == nil || *first.AlbumId != genapi.OpaqueId(albumID) {
		t.Fatalf("track album reference missing: %+v", first)
	}
	if detail.Year == nil || *detail.Year != 2026 {
		t.Fatalf("album year missing: %+v", detail)
	}
}

func TestCatalogTrackDetailMapsSong(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	trackID := navidrome.EncodeOpaqueID(navidrome.KindTrack, "nd-t1")
	rec := catalogRequest(t, h, token, http.MethodGet, "/api/v1/tracks/"+trackID)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var track genapi.Track
	if err := json.Unmarshal(rec.Body.Bytes(), &track); err != nil {
		t.Fatal(err)
	}
	if track.Title != "Tideglass" || track.Artist != "Kesh Harbor" || track.DurationMs != 72000 {
		t.Fatalf("unexpected track mapping: %+v", track)
	}
}

func TestCatalogMalformedIdentifiersFailClosed(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	cases := []struct {
		path string
		run  func(*httptest.ResponseRecorder, *http.Request)
	}{
		{"/api/v1/albums/not-an-id", func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.GetAlbum(rec, r, genapi.OpaqueAlbumId("not-an-id"))
		}},
		{"/api/v1/artists/" + navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-tideglass"), func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.GetArtist(rec, r, genapi.OpaqueArtistId(navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-tideglass")))
		}},
		{"/api/v1/tracks/" + navidrome.EncodeOpaqueID(navidrome.KindArtist, "nd-kesh"), func(rec *httptest.ResponseRecorder, r *http.Request) {
			h.GetTrack(rec, r, genapi.OpaqueTrackId(navidrome.EncodeOpaqueID(navidrome.KindArtist, "nd-kesh")))
		}},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, tc.path, nil)
		r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
		tc.run(rec, r)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s: expected 404 for wrong-kind identifier, got %d", tc.path, rec.Code)
		}
	}
}

func TestCatalogEngineNotFoundIs404(t *testing.T) {
	stub := newSubsonicStub(t)
	stub.failWith = 70
	h, token := catalogHandler(t, stub)

	albumID := navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-missing")
	rec := catalogRequest(t, h, token, http.MethodGet, "/api/v1/albums/"+albumID)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for engine data-not-found, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestCatalogEngineFailureIs502(t *testing.T) {
	stub := newSubsonicStub(t)
	stub.failWith = 10
	h, token := catalogHandler(t, stub)

	albumID := navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-tideglass")
	rec := catalogRequest(t, h, token, http.MethodGet, "/api/v1/albums/"+albumID)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 for engine failure, got %d: %s", rec.Code, rec.Body.String())
	}
}

// catalogHandlerForUnauthedTest is the same wiring; the caller simply sends
// requests without the session cookie.
func catalogHandlerForUnauthedTest(t *testing.T, stub *subsonicStub) *Handler {
	t.Helper()
	h, _ := catalogHandler(t, stub)
	return h
}

func TestCatalogRequiresSession(t *testing.T) {
	stub := newSubsonicStub(t)
	h := catalogHandlerForUnauthedTest(t, stub)

	for _, target := range []string{
		"/api/v1/artists",
		"/api/v1/albums",
		"/api/v1/tracks/" + navidrome.EncodeOpaqueID(navidrome.KindTrack, "nd-t1"),
		"/api/v1/artists/" + navidrome.EncodeOpaqueID(navidrome.KindArtist, "nd-kesh"),
		"/api/v1/media/artwork/" + navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-tideglass"),
	} {
		rec := httptest.NewRecorder()
		serveCatalogRoute(h, rec, httptest.NewRequest(http.MethodGet, target, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: expected 401 without a session, got %d", target, rec.Code)
		}
	}
}

func TestArtworkStreamsPrivately(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	albumID := navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-tideglass")
	r := httptest.NewRequest(http.MethodGet, "/api/v1/media/artwork/"+albumID, nil)
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	r.Header.Set("Remote-User", "attacker")
	r.Header.Set("Authorization", "Bearer attacker")
	rec := httptest.NewRecorder()
	h.GetArtwork(rec, r, genapi.OpaqueArtworkId(albumID), genapi.GetArtworkParams{})

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 artwork, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "image/jpeg" {
		t.Fatalf("expected upstream image content type, got %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("expected private no-store artwork, got %q", got)
	}
	if stub.identity != "alice" {
		t.Fatalf("client identity header must be replaced by the mapped identity, got %q", stub.identity)
	}
}

func TestArtworkRejectsUnknownKindsAndMapsEngineErrors(t *testing.T) {
	stub := newSubsonicStub(t)
	h, token := catalogHandler(t, stub)

	trackID := navidrome.EncodeOpaqueID(navidrome.KindTrack, "nd-t1")
	rec := catalogRequest(t, h, token, http.MethodGet, "/api/v1/media/artwork/"+trackID)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("track identifiers have no artwork; expected 404, got %d", rec.Code)
	}

	stub.failWith = 70
	albumID := navidrome.EncodeOpaqueID(navidrome.KindAlbum, "nd-noart")
	rec = catalogRequest(t, h, token, http.MethodGet, "/api/v1/media/artwork/"+albumID)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for artwork-less album, got %d: %s", rec.Code, rec.Body.String())
	}

	stub.failWith = 10
	rec = catalogRequest(t, h, token, http.MethodGet, "/api/v1/media/artwork/"+albumID)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 for engine artwork failure, got %d", rec.Code)
	}
}
