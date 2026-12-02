package integration

// Catalog browsing checks against the real fixture library through Nginx.
// The fixture catalog has two artists (Hana Ferro, Kesh Harbor) and two
// albums (Tideglass, Wool and Neon).

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func catalogGet(t *testing.T, cookie *http.Cookie, path string) (*http.Response, []byte) {
	t.Helper()
	return authedRequest(t, http.MethodGet, path, cookie, nil)
}

func decodeJSON(t *testing.T, body []byte, into any) {
	t.Helper()
	if err := json.Unmarshal(body, into); err != nil {
		t.Fatalf("decoding response %q: %v", truncate(string(body)), err)
	}
}

type catalogArtist struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type catalogAlbum struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Artist   string `json:"artist"`
	ArtistID string `json:"artistId"`
	Year     int    `json:"year"`
}

func findArtist(t *testing.T, cookie *http.Cookie, wantName string) catalogArtist {
	t.Helper()
	for _, artist := range findArtists(t, cookie, 0, 200) {
		if artist.Name == wantName {
			return artist
		}
	}
	t.Fatalf("artist %q missing from catalog listing", wantName)
	return catalogArtist{}
}

// findArtists fetches one artist page starting at the requested offset.
func findArtists(t *testing.T, cookie *http.Cookie, offset, limit int) []catalogArtist {
	t.Helper()
	resp, body := catalogGet(t, cookie, fmt.Sprintf("/api/v1/artists?limit=%d&offset=%d", limit, offset))
	expectStatus(t, resp, http.StatusOK, "artist page", body)
	var list struct {
		Artists []catalogArtist `json:"artists"`
	}
	decodeJSON(t, body, &list)
	return list.Artists
}

func renderArtists(artists []catalogArtist) string {
	names := make([]string, 0, len(artists))
	for _, artist := range artists {
		names = append(names, artist.Name)
	}
	return strings.Join(names, ", ")
}

func findAlbumInList(t *testing.T, cookie *http.Cookie, sort, wantName string) catalogAlbum {
	t.Helper()
	for _, album := range findAlbums(t, cookie, sort, 0, 200) {
		if album.Name == wantName {
			return album
		}
	}
	t.Fatalf("album %q missing from %s listing", wantName, sort)
	return catalogAlbum{}
}

// findAlbums fetches one album page starting at the requested offset.
func findAlbums(t *testing.T, cookie *http.Cookie, sort string, offset, limit int) []catalogAlbum {
	t.Helper()
	resp, body := catalogGet(t, cookie, fmt.Sprintf("/api/v1/albums?sort=%s&limit=%d&offset=%d", sort, limit, offset))
	expectStatus(t, resp, http.StatusOK, "album page", body)
	var list struct {
		Albums []catalogAlbum `json:"albums"`
	}
	decodeJSON(t, body, &list)
	return list.Albums
}

func renderAlbums(albums []catalogAlbum) string {
	names := make([]string, 0, len(albums))
	for _, album := range albums {
		names = append(names, album.Name)
	}
	return strings.Join(names, ", ")
}

func TestCatalogListsBoundedFixtureArtistsAndAlbums(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	resp, body := catalogGet(t, cookie, "/api/v1/artists?limit=1")
	expectStatus(t, resp, http.StatusOK, "bounded artist list", body)
	var bounded struct {
		Artists []catalogArtist `json:"artists"`
	}
	decodeJSON(t, body, &bounded)
	if len(bounded.Artists) != 1 {
		t.Fatalf("limit=1 must return exactly one artist, got %d", len(bounded.Artists))
	}

	findArtist(t, cookie, "Kesh Harbor")
	findArtist(t, cookie, "Hana Ferro")

	findAlbumInList(t, cookie, "alphabetical", "Tideglass")
	findAlbumInList(t, cookie, "alphabetical", "Wool and Neon")
	findAlbumInList(t, cookie, "newest", "Tideglass")

	resp, body = catalogGet(t, cookie, "/api/v1/albums?sort=invalid")
	expectStatus(t, resp, http.StatusBadRequest, "invalid album sort", body)

	resp, body = catalogGet(t, cookie, "/api/v1/artists?limit=0")
	expectStatus(t, resp, http.StatusBadRequest, "non-positive artist limit", body)

	resp, body = catalogGet(t, cookie, "/api/v1/artists?offset=-1")
	expectStatus(t, resp, http.StatusBadRequest, "negative artist offset", body)

	resp, body = catalogGet(t, cookie, "/api/v1/albums?offset=-1")
	expectStatus(t, resp, http.StatusBadRequest, "negative album offset", body)
}

// Continuation paging must walk the real fixture catalog one entry at a
// time: each offset request returns the next catalog entry and the offsets
// past the end return empty pages.
func TestCatalogListsPageInSteps(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	all := findAlbums(t, cookie, "alphabetical", 0, 200)
	if len(all) < 2 {
		t.Fatalf("expected at least 2 fixture albums, got %d", len(all))
	}
	for offset, want := range all {
		step := findAlbums(t, cookie, "alphabetical", offset, 1)
		if len(step) != 1 || step[0].ID != want.ID {
			t.Fatalf("albums offset=%d: expected exactly %q, got %s", offset, want.Name, renderAlbums(step))
		}
	}
	if len(all) < 200 {
		beyond := findAlbums(t, cookie, "alphabetical", len(all), 2)
		if len(beyond) != 0 {
			t.Fatalf("offset past the end must return an empty page, got %d", len(beyond))
		}
	}

	artistList := findArtists(t, cookie, 0, 200)
	if len(artistList) < 2 {
		t.Fatalf("expected at least 2 fixture artists, got %d", len(artistList))
	}
	for offset, want := range artistList {
		step := findArtists(t, cookie, offset, 1)
		if len(step) != 1 || step[0].ID != want.ID {
			t.Fatalf("artists offset=%d: expected exactly %q, got %s", offset, want.Name, renderArtists(step))
		}
	}
	if len(artistList) < 200 {
		beyondArtists := findArtists(t, cookie, len(artistList), 2)
		if len(beyondArtists) != 0 {
			t.Fatalf("offset past the end must return an empty page, got %d", len(beyondArtists))
		}
	}
}

func TestCatalogArtistAlbumTrackChain(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	artist := findArtist(t, cookie, "Kesh Harbor")
	resp, body := catalogGet(t, cookie, "/api/v1/artists/"+artist.ID)
	expectStatus(t, resp, http.StatusOK, "artist detail", body)
	var detail struct {
		ID     string         `json:"id"`
		Name   string         `json:"name"`
		Albums []catalogAlbum `json:"albums"`
	}
	decodeJSON(t, body, &detail)
	if detail.Name != "Kesh Harbor" || detail.ID != artist.ID {
		t.Fatalf("unexpected artist detail: %s", truncate(string(body)))
	}
	var tideglass catalogAlbum
	found := false
	for _, album := range detail.Albums {
		if album.Name == "Tideglass" {
			tideglass = album
			found = true
		}
	}
	if !found {
		t.Fatalf("Tideglass missing from artist detail: %s", truncate(string(body)))
	}
	if tideglass.ArtistID == "" || tideglass.Year == 0 {
		t.Fatalf("album listing must carry artist and year references: %+v", tideglass)
	}

	// Album detail keeps the fixture disc and track order.
	resp, body = catalogGet(t, cookie, "/api/v1/albums/"+tideglass.ID)
	expectStatus(t, resp, http.StatusOK, "album detail", body)
	var albumDetail struct {
		ID     string           `json:"id"`
		Name   string           `json:"name"`
		Tracks []map[string]any `json:"tracks"`
	}
	decodeJSON(t, body, &albumDetail)
	if albumDetail.Name != "Tideglass" || len(albumDetail.Tracks) != 4 {
		t.Fatalf("unexpected album detail: %s", truncate(string(body)))
	}
	wantTitles := []string{"Tideglass", "Low Water Light", "North Pier", "Ballast Hymn"}
	var firstTrackID string
	for index, track := range albumDetail.Tracks {
		if track["title"] != wantTitles[index] {
			t.Fatalf("track order broken at %d: got %v want %s", index, track["title"], wantTitles[index])
		}
		if index == 0 {
			firstTrackID, _ = track["id"].(string)
		}
		if track["albumId"] != tideglass.ID {
			t.Fatalf("track album reference must equal the album id: %+v", track)
		}
	}

	// Track detail matches the album listing entry.
	resp, body = catalogGet(t, cookie, "/api/v1/tracks/"+firstTrackID)
	expectStatus(t, resp, http.StatusOK, "track detail", body)
	var trackDetail map[string]any
	decodeJSON(t, body, &trackDetail)
	if trackDetail["title"] != "Tideglass" || trackDetail["id"] != firstTrackID {
		t.Fatalf("unexpected track detail: %s", truncate(string(body)))
	}
	duration, _ := trackDetail["durationMs"].(float64)
	if duration != 72000 {
		t.Fatalf("expected the 72s fixture track in ms, got %v", duration)
	}
}

func TestCatalogArtworkDelivery(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	album := findAlbumInList(t, cookie, "alphabetical", "Tideglass")
	resp, body := catalogGet(t, cookie, "/api/v1/media/artwork/"+album.ID+"?size=300")
	expectStatus(t, resp, http.StatusOK, "album artwork", body)
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "image/") {
		t.Fatalf("expected an image content type, got %q", ct)
	}
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("artwork must be private and uncacheable, got %q", got)
	}
	if len(body) == 0 {
		t.Fatal("artwork body must not be empty")
	}

	resp, body = catalogGet(t, cookie, "/api/v1/media/artwork/"+album.ID)
	if resp.StatusCode != http.StatusOK || len(body) == 0 {
		t.Fatalf("unclamped size must still deliver artwork: %d %d bytes", resp.StatusCode, len(body))
	}
}

func TestCatalogArtworkBoundaries(t *testing.T) {
	album := findAlbumInList(t, session(t, userAlice, passAlice), "alphabetical", "Tideglass")
	track := findTrack(t, session(t, userAlice, passAlice), "Wool", "Wool and Neon")
	trackID, _ := track["id"].(string)

	// No session.
	resp, body := doRequest(t, http.MethodGet, "/api/v1/media/artwork/"+album.ID, nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated artwork must fail with 401, got %d %s", resp.StatusCode, truncate(string(body)))
	}

	// Track identifiers carry no artwork.
	cookie := session(t, userAlice, passAlice)
	resp, body = catalogGet(t, cookie, "/api/v1/media/artwork/"+trackID)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("track-kind artwork must fail with 404, got %d %s", resp.StatusCode, truncate(string(body)))
	}

	// Malformed identifiers fail identically to unknown ones.
	for _, id := range []string{"junk", "al-", "%2e%2e"} {
		resp, body = catalogGet(t, cookie, "/api/v1/media/artwork/"+id)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("malformed artwork id %q must fail with 404, got %d", id, resp.StatusCode)
		}
	}
}

func TestCatalogUnknownIdentifiersAre404(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	unknownAlbum := mustEncodeTestID(t, "al", "does-not-exist")
	unknownArtist := mustEncodeTestID(t, "ar", "does-not-exist")
	unknownTrack := mustEncodeTestID(t, "tr", "does-not-exist")
	for _, path := range []string{
		"/api/v1/albums/" + unknownAlbum,
		"/api/v1/artists/" + unknownArtist,
		"/api/v1/tracks/" + unknownTrack,
	} {
		resp, body := catalogGet(t, cookie, path)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s: unknown identifier must fail with 404, got %d %s", path, resp.StatusCode, truncate(string(body)))
		}
		if ct := resp.Header.Get("Content-Type"); ct != "application/problem+json" {
			t.Fatalf("%s: expected problem+json, got %q", path, ct)
		}
	}
}

func TestCatalogSearchTrackResolvesThroughDetail(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	track := findTrack(t, cookie, "Wool", "Wool and Neon")
	trackID, _ := track["id"].(string)

	resp, body := catalogGet(t, cookie, "/api/v1/tracks/"+trackID)
	expectStatus(t, resp, http.StatusOK, "searched track detail", body)
	var detail map[string]any
	decodeJSON(t, body, &detail)
	if detail["albumId"] == "" || detail["artistId"] == "" {
		t.Fatalf("searched track detail must carry album and artist references: %s", truncate(string(body)))
	}
	albumID, _ := detail["albumId"].(string)
	resp, body = catalogGet(t, cookie, "/api/v1/albums/"+albumID)
	expectStatus(t, resp, http.StatusOK, "album from track detail", body)
}

// mustEncodeTestID mirrors the server's opaque encoding for negative tests.
func mustEncodeTestID(t *testing.T, prefix, raw string) string {
	t.Helper()
	return prefix + "-" + base64.RawURLEncoding.EncodeToString([]byte(raw))
}
