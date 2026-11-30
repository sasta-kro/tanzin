package api

// Focused regressions for the media proxy's upstream response mapping. Each
// case drives the real proxy against a canned upstream and asserts exactly
// what the client may see.

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"tanzin/api/internal/navidrome"
)

func proxyTestCase(t *testing.T, contentType, body string, status int, extraHeaders map[string]string) (*mediaProxy, *httptest.ResponseRecorder, *http.Request) {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for key, value := range extraHeaders {
			w.Header().Set(key, value)
		}
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Set-Cookie", "navidrome_session=leak; Path=/")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(upstream.Close)

	nav, err := navidrome.NewClient(upstream.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	proxy := newMediaProxy(nav, testConfig(), testLogger())

	inbound := httptest.NewRequest(http.MethodGet, "/api/v1/media/tracks/tr-abc", nil)
	navReq, err := nav.NewStreamRequest(context.Background(), "alice", "mf-1")
	if err != nil {
		t.Fatal(err)
	}
	inbound = inbound.WithContext(context.WithValue(inbound.Context(), upstreamRequestKey{}, navReq))
	return proxy, httptest.NewRecorder(), inbound
}

func runProxy(t *testing.T, proxy *mediaProxy, recorder *httptest.ResponseRecorder, inbound *http.Request) {
	t.Helper()
	proxy.proxy.ServeHTTP(recorder, inbound)
}

func assertProblem(t *testing.T, recorder *httptest.ResponseRecorder, wantStatus int, mustNot []string) {
	t.Helper()
	if recorder.Code != wantStatus {
		t.Fatalf("expected %d, got %d: %s", wantStatus, recorder.Code, recorder.Body.String())
	}
	if got := recorder.Header().Get("Content-Type"); got != "application/problem+json" {
		t.Fatalf("expected problem+json, got %q", got)
	}
	body := recorder.Body.String()
	for _, banned := range mustNot {
		if strings.Contains(body, banned) {
			t.Fatalf("response leaked %q: %s", banned, body)
		}
	}
	if recorder.Header().Get("Location") != "" {
		t.Fatal("Location header leaked to the client")
	}
	if recorder.Header().Get("Set-Cookie") != "" {
		t.Fatal("upstream cookie leaked to the client")
	}
}

func TestMediaProxyRelaysVerifiedPartialAudio(t *testing.T) {
	proxy, recorder, inbound := proxyTestCase(t, "audio/flac", "partial-bytes", http.StatusPartialContent, map[string]string{
		"Content-Range": "bytes 0-11/7429987",
	})
	runProxy(t, proxy, recorder, inbound)

	if recorder.Code != http.StatusPartialContent {
		t.Fatalf("expected 206, got %d", recorder.Code)
	}
	if got := recorder.Header().Get("Content-Range"); got != "bytes 0-11/7429987" {
		t.Fatalf("partial Content-Range lost: %q", got)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("partial stream must stay private, got %q", got)
	}
	if recorder.Header().Get("Set-Cookie") != "" {
		t.Fatal("upstream cookie leaked on a partial stream")
	}
	body, _ := io.ReadAll(recorder.Body)
	if string(body) != "partial-bytes" {
		t.Fatalf("partial bytes altered: %q", string(body))
	}
}

func TestMediaProxyRejectsUnverifiablePartialContent(t *testing.T) {
	// A 206 without audio content is not media.
	proxy, recorder, inbound := proxyTestCase(t, "text/html", "<html>partial</html>", http.StatusPartialContent, map[string]string{
		"Content-Range": "bytes 0-11/100",
	})
	runProxy(t, proxy, recorder, inbound)
	assertProblem(t, recorder, http.StatusBadGateway, []string{"<html>"})

	// A 206 without a Content-Range cannot be validated either.
	proxy, recorder, inbound = proxyTestCase(t, "audio/flac", "rangeless", http.StatusPartialContent, nil)
	runProxy(t, proxy, recorder, inbound)
	assertProblem(t, recorder, http.StatusBadGateway, nil)
}

func TestMediaProxyMapsRangeRejectionToProblemWithRange(t *testing.T) {
	proxy, recorder, inbound := proxyTestCase(t, "text/plain", "range not satisfiable", http.StatusRequestedRangeNotSatisfiable, map[string]string{
		"Content-Range": "bytes */7429987",
	})
	runProxy(t, proxy, recorder, inbound)

	assertProblem(t, recorder, http.StatusRequestedRangeNotSatisfiable, []string{"range not satisfiable"})
	if got := recorder.Header().Get("Content-Range"); got != "bytes */7429987" {
		t.Fatalf("416 must keep the normative Content-Range, got %q", got)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("416 replacement must not be stored, got %q", got)
	}
}

func TestMediaProxyCollapsesRedirectsAndUpstreamErrors(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		contType   string
		body       string
		extra      map[string]string
		wantStatus int
	}{
		{"redirect drops location", http.StatusFound, "text/html", "/elsewhere", map[string]string{"Location": "http://upstream.internal/secret"}, http.StatusBadGateway},
		{"html error page sanitized", http.StatusBadGateway, "text/html", "<html>oops stack trace</html>", nil, http.StatusBadGateway},
		{"upstream not found stays 404", http.StatusNotFound, "text/plain", "no route", nil, http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			proxy, recorder, inbound := proxyTestCase(t, tc.contType, tc.body, tc.status, tc.extra)
			runProxy(t, proxy, recorder, inbound)
			assertProblem(t, recorder, tc.wantStatus, []string{tc.body, "upstream.internal"})
		})
	}
}

func TestArtworkProxyAllowsOnlySafeRasterTypes(t *testing.T) {
	allowed := []string{"image/jpeg", "image/png", "image/webp", "image/gif"}
	for _, contentType := range allowed {
		t.Run(contentType, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", contentType)
				w.Header().Set("Set-Cookie", "navidrome_session=leak; Path=/")
				_, _ = io.WriteString(w, "imagebytes")
			}))
			t.Cleanup(upstream.Close)

			nav, err := navidrome.NewClient(upstream.URL, "Remote-User", "tanzin-api")
			if err != nil {
				t.Fatal(err)
			}
			proxy := newArtworkProxy(nav, testConfig(), testLogger())
			inbound := httptest.NewRequest(http.MethodGet, "/api/v1/media/artwork/al-abc", nil)
			artReq, err := nav.NewCoverArtRequest(context.Background(), "alice", "mf-1", 0)
			if err != nil {
				t.Fatal(err)
			}
			inbound = inbound.WithContext(context.WithValue(inbound.Context(), upstreamRequestKey{}, artReq))

			recorder := httptest.NewRecorder()
			proxy.proxy.ServeHTTP(recorder, inbound)
			if recorder.Code != http.StatusOK {
				t.Fatalf("%s should pass, got %d: %s", contentType, recorder.Code, recorder.Body.String())
			}
			if recorder.Header().Get("Set-Cookie") != "" {
				t.Fatal("upstream cookie leaked on artwork")
			}
		})
	}

	for _, contentType := range []string{"image/svg+xml", "text/html", "application/octet-stream"} {
		t.Run(contentType, func(t *testing.T) {
			proxy, recorder, inbound := proxyTestCase(t, contentType, "<svg>script</svg>", http.StatusOK, nil)
			runProxy(t, proxy, recorder, inbound)
			assertProblem(t, recorder, http.StatusBadGateway, []string{"<svg>"})
		})
	}
}
