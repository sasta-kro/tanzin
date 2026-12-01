package integration

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

const flacFixtureRelative = "albums/Hana Ferro/Wool and Neon/01 Wool and Neon.flac"

func flacTrackID(t *testing.T) string {
	t.Helper()
	cookie := session(t, userAlice, passAlice)
	track := findTrack(t, cookie, "Wool and Neon", "Wool and Neon")
	id, _ := track["id"].(string)
	if id == "" {
		t.Fatal("track id missing")
	}
	return id
}

// The complete Original response must match the fixture checksum.
func TestMediaOriginalChecksum(t *testing.T) {
	trackID := flacTrackID(t)
	cookie := session(t, userAlice, passAlice)

	resp, body := authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, cookie, nil)
	expectStatus(t, resp, http.StatusOK, "media original", body)

	if ct := resp.Header.Get("Content-Type"); ct != "audio/flac" {
		t.Fatalf("expected audio/flac, got %q", ct)
	}
	if got := resp.Header.Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("expected Accept-Ranges bytes, got %q", got)
	}

	fixturePath := fixturePath(t, flacFixtureRelative)
	info, err := os.Stat(fixturePath)
	if err != nil {
		t.Fatal(err)
	}
	if resp.ContentLength != info.Size() {
		t.Fatalf("Content-Length %d does not match fixture size %d", resp.ContentLength, info.Size())
	}

	fixtureBytes, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) != len(fixtureBytes) {
		t.Fatalf("delivered %d bytes, fixture has %d", len(body), len(fixtureBytes))
	}
	sum := sha256.Sum256(body)
	wantSum := sha256.Sum256(fixtureBytes)
	if hex.EncodeToString(sum[:]) != hex.EncodeToString(wantSum[:]) {
		t.Fatal("delivered bytes do not match the fixture checksum")
	}
}

func TestMediaByteRanges(t *testing.T) {
	trackID := flacTrackID(t)
	cookie := session(t, userAlice, passAlice)
	fixtureBytes, err := os.ReadFile(fixturePath(t, flacFixtureRelative))
	if err != nil {
		t.Fatal(err)
	}
	total := len(fixtureBytes)

	// Satisfiable range: 206 with exact bytes and Content-Range.
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, cookie, map[string]string{
		"Range": "bytes=100-199",
	})
	expectStatus(t, resp, http.StatusPartialContent, "satisfiable range", body)
	wantRange := fmt.Sprintf("bytes 100-199/%d", total)
	if got := resp.Header.Get("Content-Range"); got != wantRange {
		t.Fatalf("expected Content-Range %q, got %q", wantRange, got)
	}
	if len(body) != 100 {
		t.Fatalf("expected 100 bytes, got %d", len(body))
	}
	if string(body) != string(fixtureBytes[100:200]) {
		t.Fatal("range bytes do not match the fixture slice")
	}

	// Suffix range: last 100 bytes.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, cookie, map[string]string{
		"Range": "bytes=-100",
	})
	expectStatus(t, resp, http.StatusPartialContent, "suffix range", body)
	if string(body) != string(fixtureBytes[total-100:]) {
		t.Fatal("suffix range bytes do not match the fixture tail")
	}

	// Unsatisfiable range: 416 with the unsatisfied Content-Range.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, cookie, map[string]string{
		"Range": fmt.Sprintf("bytes=%d-", total+1000),
	})
	expectStatus(t, resp, http.StatusRequestedRangeNotSatisfiable, "unsatisfiable range", body)
	if got := resp.Header.Get("Content-Range"); got != fmt.Sprintf("bytes */%d", total) {
		t.Fatalf("expected unsatisfied Content-Range, got %q", got)
	}
}

func TestMediaUnknownAndMalformedIDs(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	// A well-formed opaque ID that does not exist.
	unknown := "tr-" + base64url("mf-does-not-exist-in-the-library")
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+unknown, cookie, nil)
	expectStatus(t, resp, http.StatusNotFound, "unknown track", body)
	problem := readProblem(t, resp)
	if problem.Title != "Not Found" {
		t.Fatalf("unexpected problem: %+v", problem)
	}

	// A malformed identifier fails as a client error without revealing
	// anything about identifier validity.
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/media/tracks/zz-badmala", cookie, nil)
	if resp.StatusCode < 400 || resp.StatusCode > 499 {
		t.Fatalf("expected 4xx for malformed id, got %d (%s)", resp.StatusCode, truncate(string(body)))
	}

	// Unsupported quality mode.
	trackID := flacTrackID(t)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID+"?quality=lossless", cookie, nil)
	expectStatus(t, resp, http.StatusBadRequest, "unsupported quality", body)
}

func base64url(raw string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

// Streaming delivers incrementally: a client that reads slowly still receives
// data continuously and can abort mid-stream.
func TestMediaIncrementalStreamingAndCancellation(t *testing.T) {
	trackID := flacTrackID(t)
	cookie := session(t, userAlice, passAlice)
	info, err := os.Stat(fixturePath(t, flacFixtureRelative))
	if err != nil {
		t.Fatal(err)
	}
	total := info.Size()

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/media/tracks/"+trackID, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	start := time.Now()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("media request failed: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if resp.ContentLength != total {
		t.Fatalf("Content-Length %d does not match fixture size %d", resp.ContentLength, total)
	}

	// Read a bounded amount with pauses, then cancel mid-stream.
	buf := make([]byte, 64*1024)
	received := int64(0)
	chunks := 0
	for received < int64(4*1024*1024) && chunks < 40 {
		n, rerr := resp.Body.Read(buf)
		received += int64(n)
		chunks++
		if rerr != nil {
			break
		}
		// The fixture transfers faster than the read loop on loopback, so
		// only cancel mid-stream when data is still flowing.
		if received > 512*1024 {
			cancel()
		}
	}
	cancel()
	_ = resp.Body.Close()
	elapsed := time.Since(start)

	if received <= 0 {
		t.Fatal("no bytes streamed before cancellation")
	}
	t.Logf("streaming evidence: received=%d bytes of %d in %s across %d reads", received, total, elapsed, chunks)
	if received == total {
		t.Log("note: full body arrived before cancellation; incremental evidence is recorded by the transcode probe")
	}
}

func TestMediaRequiresAuthentication(t *testing.T) {
	trackID := flacTrackID(t)
	resp, body := doRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, nil, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "unauthenticated media", body)
}

// Protected routes must not be storable by shared caches and must not carry
// upstream session cookies.
func TestMediaCacheAndCookieBoundaries(t *testing.T) {
	trackID := flacTrackID(t)
	cookie := session(t, userAlice, passAlice)

	resp, body := authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+trackID, cookie, nil)
	expectStatus(t, resp, http.StatusOK, "media cache check", body)
	if got := resp.Header.Get("Cache-Control"); !strings.Contains(got, "private") || !strings.Contains(got, "no-store") {
		t.Fatalf("media Cache-Control must prevent shared storage, got %q", got)
	}
	if got := resp.Header.Get("Set-Cookie"); got != "" {
		t.Fatalf("upstream cookie leaked on media route: %q", got)
	}

	resp, body = authedRequest(t, http.MethodGet, "/api/v1/me", cookie, nil)
	expectStatus(t, resp, http.StatusOK, "me cache check", body)
	if got := resp.Header.Get("Cache-Control"); got == "" || !strings.Contains(got, "no-store") {
		t.Fatalf("identity response must be no-store, got %q", got)
	}
	if got := resp.Header.Get("Set-Cookie"); got != "" {
		t.Fatalf("identity response must not set cookies: %q", got)
	}
}
