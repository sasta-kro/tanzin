package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/config"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/observe"
	"tanzin/api/internal/ratelimit"
)

// telemetryForTests wires the telemetry endpoint against the shared fakes and
// returns a live server plus the metrics registry backing the handler. The
// telemetry limiter defaults to a generous bound; pass a tighter one for the
// rate-limit case.
func telemetryForTests(t *testing.T, telemetryLimiter *ratelimit.Limiter) (*httptest.Server, *observe.Metrics, config.Config) {
	t.Helper()
	store := newStubStore(fixtureUsers())
	if _, err := store.CreateSessionForState(context.Background(), fixtureAliceID.String(), 1); err != nil {
		t.Fatal(err)
	}
	checker := &stubChecker{ok: true}
	h := handlerForTests(t, store, checker, ratelimit.New(1000, time.Minute))
	metrics := observe.NewMetrics()
	h.metrics = metrics
	h.telemetryLimiter = telemetryLimiter
	mw := &httpx.Middleware{Logger: testLogger()}
	router := newTestRouter(h, mw, metrics)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	return server, metrics, h.cfg
}

func newTestRouter(h *Handler, mw *httpx.Middleware, metrics *observe.Metrics) http.Handler {
	return NewRouter(h, mw, metrics.Handler())
}

func postTelemetry(t *testing.T, server *httptest.Server, body string, cookie, origin string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, server.URL+"/api/v1/telemetry/playback", bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func scrapeMetric(t *testing.T, metrics *observe.Metrics, name string) string {
	t.Helper()
	recorder := httptest.NewRecorder()
	metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := recorder.Body.String()
	var found string
	for _, line := range bytes.Split([]byte(body), []byte("\n")) {
		if bytes.HasPrefix(line, []byte(name)) {
			found = string(line)
		}
	}
	return found
}

func TestReportPlaybackTelemetryAccepted(t *testing.T) {
	server, metrics, cfg := telemetryForTests(t, ratelimit.New(1000, time.Minute))
	cookie := cfg.CookieName + "=token-for-alice"

	report := map[string]any{
		"quality":        "standard",
		"delivery":       "converted",
		"connectionKind": "4g",
		"startupMs":      950,
		"stalls":         2,
		"stallMs":        1400,
		"errors":         []map[string]any{{"category": "network", "count": 1}},
	}
	encoded, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	resp := postTelemetry(t, server, string(encoded), cookie, "http://localhost:18080")
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", resp.StatusCode)
	}
	if cache := resp.Header.Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("cache-control = %q", cache)
	}

	if line := scrapeMetric(t, metrics, "tanzin_telemetry_reports_total{outcome=\"accepted\"}"); line == "" {
		t.Fatal("accepted report counter missing")
	}
	if line := scrapeMetric(t, metrics, "tanzin_playback_startup_seconds_bucket"); !bytes.Contains([]byte(line), []byte(`quality="standard"`)) || !bytes.Contains([]byte(line), []byte(`delivery="converted"`)) {
		t.Fatalf("startup histogram missing bounded labels: %q", line)
	}
	if line := scrapeMetric(t, metrics, "tanzin_playback_stalls_total{quality=\"standard\"}"); line == "" {
		t.Fatal("stall counter missing")
	}
	if line := scrapeMetric(t, metrics, "tanzin_playback_errors_total{category=\"network\",quality=\"standard\"}"); line == "" {
		t.Fatal("error counter missing")
	}
}

func TestReportPlaybackTelemetryMalformedDropped(t *testing.T) {
	server, metrics, cfg := telemetryForTests(t, ratelimit.New(1000, time.Minute))
	cookie := cfg.CookieName + "=token-for-alice"

	// Unknown fields and out-of-enum values must never surface in the player.
	resp := postTelemetry(t, server, `{"quality":"ultra","stalls":3}`, cookie, "http://localhost:18080")
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", resp.StatusCode)
	}
	resp = postTelemetry(t, server, `not json`, cookie, "http://localhost:18080")
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", resp.StatusCode)
	}
	if line := scrapeMetric(t, metrics, "tanzin_telemetry_reports_total{outcome=\"rejected\"}"); line == "" {
		t.Fatal("rejected report counter missing")
	}
	if line := scrapeMetric(t, metrics, "tanzin_playback_stalls_total{quality=\"ultra\"}"); line != "" {
		t.Fatalf("out-of-enum quality reached metrics: %q", line)
	}
}

func TestReportPlaybackTelemetryAuthAndOrigin(t *testing.T) {
	server, metrics, cfg := telemetryForTests(t, ratelimit.New(1000, time.Minute))

	// Unauthenticated reports are refused before metrics change.
	resp := postTelemetry(t, server, `{"quality":"original"}`, "", "http://localhost:18080")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d, want 401", resp.StatusCode)
	}
	// A foreign origin is refused even with a valid session.
	resp = postTelemetry(t, server, `{"quality":"original"}`, cfg.CookieName+"=token-for-alice", "https://evil.example")
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign origin status = %d, want 403", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	if bytes.Contains(body, []byte("token")) {
		t.Fatal("problem response leaked credential material")
	}
	if line := scrapeMetric(t, metrics, "tanzin_telemetry_reports_total{outcome=\"accepted\"}"); line != "" {
		t.Fatal("unauthenticated report reached metrics")
	}
}

func TestReportPlaybackTelemetryRateLimited(t *testing.T) {
	server, _, cfg := telemetryForTests(t, ratelimit.New(1, time.Minute))
	cookie := cfg.CookieName + "=token-for-alice"

	first := postTelemetry(t, server, `{"quality":"original"}`, cookie, "http://localhost:18080")
	if first.StatusCode != http.StatusNoContent {
		t.Fatalf("first status = %d, want 204", first.StatusCode)
	}
	second := postTelemetry(t, server, `{"quality":"original"}`, cookie, "http://localhost:18080")
	if second.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second status = %d, want 429", second.StatusCode)
	}
	if retryAfter := second.Header.Get("Retry-After"); retryAfter == "" {
		t.Fatal("missing Retry-After on telemetry rate limit")
	}
}

// The generated binding must expose the schema shape the client sends.
func TestPlaybackTelemetryBindingShape(t *testing.T) {
	var report genapi.PlaybackTelemetryReport
	data, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"trackId", "trackName", "userId", "sessionId", "query", "lyrics"} {
		if _, present := fields[forbidden]; present {
			t.Fatalf("telemetry schema exposes %q", forbidden)
		}
	}
}
