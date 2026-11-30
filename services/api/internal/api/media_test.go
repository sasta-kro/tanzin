package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tanzin/api/internal/config"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/navidrome"
)

func testConfig() config.Config {
	return config.Config{
		NavidromeBaseURL:    "unused",
		NavidromeUserHeader: "Remote-User",
		NavidromeClientName: "tanzin-api",
		CookieName:          "tanzin_session",
	}
}

// mediaProxy must drop every client-supplied identity and authentication
// header before the upstream request leaves Tanzin.
func TestMediaProxyStripsClientHeadersAndForwardsRange(t *testing.T) {
	var upstreamHeaders http.Header
	var upstreamCookie string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHeaders = r.Header.Clone()
		upstreamCookie = r.Header.Get("Cookie")
		w.Header().Set("Content-Type", "audio/flac")
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Set-Cookie", "navidrome_session=secret; Path=/")
		_, _ = w.Write(bytes.Repeat([]byte{0x01}, 4096))
	}))
	defer upstream.Close()

	nav, err := navidrome.NewClient(upstream.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	proxy := newMediaProxy(nav, testConfig(), testLogger())

	navReq, err := nav.NewStreamRequest(context.Background(), "alice", "mf-1")
	if err != nil {
		t.Fatal(err)
	}
	// GetTrackMedia forwards the client's byte range onto the upstream
	// request before proxying.
	navReq.Header.Set("Range", "bytes=100-199")

	inbound := httptest.NewRequest(http.MethodGet, "/api/v1/media/tracks/tr-abc", nil)
	inbound.Header.Set("Cookie", "tanzin_session=leaked-client-cookie")
	inbound.Header.Set("Remote-User", "attacker")
	inbound.Header.Set("X-Forwarded-For", "9.9.9.9")
	inbound.Header.Set("X-Forwarded-User", "attacker")
	inbound.Header.Set("Authorization", "Bearer attacker")
	inbound.Header.Set("Range", "bytes=100-199")
	inbound = inbound.WithContext(context.WithValue(inbound.Context(), upstreamRequestKey{}, navReq))

	recorder := httptest.NewRecorder()
	proxy.proxy.ServeHTTP(recorder, inbound)

	if upstreamCookie != "" {
		t.Fatalf("client cookie reached upstream: %q", upstreamCookie)
	}
	if got := upstreamHeaders.Get("Remote-User"); got != "alice" {
		t.Fatalf("expected mapped identity alice upstream, got %q", got)
	}
	if got := upstreamHeaders.Get("X-Forwarded-For"); got != "" {
		t.Fatalf("client X-Forwarded-For reached upstream: %q", got)
	}
	if got := upstreamHeaders.Get("Authorization"); got != "" {
		t.Fatalf("client Authorization reached upstream: %q", got)
	}
	if got := upstreamHeaders.Get("Range"); got != "bytes=100-199" {
		t.Fatalf("client Range was not forwarded: %q", got)
	}
	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recorder.Code)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("expected private no-store on media response, got %q", got)
	}
	if got := recorder.Header().Get("Set-Cookie"); got != "" {
		t.Fatalf("upstream Set-Cookie leaked to client: %q", got)
	}
	body, _ := io.ReadAll(recorder.Body)
	if len(body) != 4096 {
		t.Fatalf("expected full body, got %d bytes", len(body))
	}
}

// The Subsonic failure-in-a-200-body pattern must not be relayed as audio.
func TestMediaProxyMapsFailureInOKBody(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"subsonic-response":{"status":"failed","error":{"code":70,"message":"data not found"}}}`))
	}))
	defer upstream.Close()

	nav, err := navidrome.NewClient(upstream.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	proxy := newMediaProxy(nav, testConfig(), testLogger())

	navReq, err := nav.NewStreamRequest(context.Background(), "alice", "mf-unknown")
	if err != nil {
		t.Fatal(err)
	}
	inbound := httptest.NewRequest(http.MethodGet, "/api/v1/media/tracks/tr-abc", nil)
	inbound = inbound.WithContext(context.WithValue(inbound.Context(), upstreamRequestKey{}, navReq))

	recorder := httptest.NewRecorder()
	proxy.proxy.ServeHTTP(recorder, inbound)

	if recorder.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for upstream data-not-found, got %d", recorder.Code)
	}
	var problem struct {
		Title  string `json:"title"`
		Status int    `json:"status"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
		t.Fatalf("expected problem body, got %q", recorder.Body.String())
	}
	if problem.Status != http.StatusNotFound || !strings.Contains(problem.Title, "Not Found") {
		t.Fatalf("unexpected problem payload: %+v", problem)
	}
}

func TestMediaProxyMapsEngineDown(t *testing.T) {
	nav, err := navidrome.NewClient("http://127.0.0.1:1", "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	proxy := newMediaProxy(nav, testConfig(), testLogger())

	navReq, err := nav.NewStreamRequest(context.Background(), "alice", "mf-1")
	if err != nil {
		t.Fatal(err)
	}
	inbound := httptest.NewRequest(http.MethodGet, "/api/v1/media/tracks/tr-abc", nil)
	inbound = inbound.WithContext(context.WithValue(inbound.Context(), upstreamRequestKey{}, navReq))

	recorder := httptest.NewRecorder()
	proxy.proxy.ServeHTTP(recorder, inbound)

	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 when engine is unreachable, got %d", recorder.Code)
	}
}

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// A controlled slow internal fixture proves that bytes reach the client
// while the upstream is still producing them, and that canceling the client
// cancels the upstream request.
func TestMediaProxyFlushesIncrementallyAndCancelsUpstream(t *testing.T) {
	const chunkCount = 8
	const chunkDelay = 120 * time.Millisecond

	var upstreamCanceled atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		for i := 0; i < chunkCount; i++ {
			select {
			case <-r.Context().Done():
				upstreamCanceled.Store(true)
				return
			case <-time.After(chunkDelay):
			}
			_, _ = w.Write([]byte("chunk"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstream.Close()

	nav, err := navidrome.NewClient(upstream.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	proxy := newMediaProxy(nav, testConfig(), testLogger())
	mw := &httpx.Middleware{Logger: testLogger(), TrustedProxyCIDRs: []netip.Prefix{netip.MustParsePrefix("172.28.0.10/32")}}

	// The proxy runs behind the shared middleware exactly like the real
	// router: the logging writer sits between the proxy and the client.
	media := mw.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		navReq, err := nav.NewStreamRequest(r.Context(), "alice", "mf-1")
		if err != nil {
			t.Error(err)
			return
		}
		proxy.proxy.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), upstreamRequestKey{}, navReq)))
	}))

	server := httptest.NewServer(media)
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("media request failed: %v", err)
	}
	// Read the first chunk and record its arrival time before the upstream
	// has finished producing.
	buf := make([]byte, 16)
	var firstChunkArrival time.Duration
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 && firstChunkArrival == 0 {
			firstChunkArrival = time.Since(start)
		}
		if rerr != nil || (n > 0 && firstChunkArrival > 0) {
			break
		}
	}

	// First bytes must arrive well before the upstream would finish if the
	// response were buffered to completion (chunkCount * chunkDelay).
	if firstChunkArrival > time.Duration(chunkCount)*chunkDelay/2 {
		t.Fatalf("first chunk arrived after %s, expected incremental delivery well before %s",
			firstChunkArrival, time.Duration(chunkCount)*chunkDelay/2)
	}

	// Cancel mid-stream; the upstream must observe the cancellation.
	cancel()
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if upstreamCanceled.Load() {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !upstreamCanceled.Load() {
		t.Fatal("upstream did not observe the client cancellation")
	}
}
