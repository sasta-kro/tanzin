package observe

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestObserveRequestBoundedLabels(t *testing.T) {
	metrics := NewMetrics()
	metrics.ObserveRequest("/api/v1/tracks/{id}", http.MethodGet, 200, 25*time.Millisecond)
	// Overlong and unmatched routes must collapse so label cardinality stays
	// bounded even if routing ever leaks raw paths.
	metrics.ObserveRequest(strings.Repeat("x", 200), http.MethodGet, 200, time.Millisecond)
	metrics.ObserveRequest("", http.MethodPost, 502, time.Second)

	body := scrape(t, metrics)
	for _, want := range []string{
		`tanzin_http_requests_total{`,
		`route="/api/v1/tracks/{id}",`,
		`method="GET",`,
		`status="2xx"} 1`,
		`route="unmatched"`,
		`tanzin_http_request_duration_seconds_bucket{`,
		`le="0.025"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("exposition missing %q", want)
		}
	}
	if strings.Contains(body, strings.Repeat("x", 200)) {
		t.Fatal("overlong route reached the exposition")
	}
}

func TestPlaybackTelemetryMetrics(t *testing.T) {
	metrics := NewMetrics()
	metrics.ObservePlaybackStartup("original", "direct", 0.62)
	metrics.AddPlaybackStalls("standard", 3)
	metrics.ObservePlaybackStall("standard", 1.2)
	metrics.AddPlaybackError("decode", "original", 2)
	metrics.AddTelemetryReport(TelemetryAccepted)

	body := scrape(t, metrics)
	for _, want := range []string{
		`tanzin_playback_startup_seconds_bucket{delivery="direct",quality="original",le="0.75"} 1`,
		`tanzin_playback_stalls_total{quality="standard"} 3`,
		`tanzin_playback_stall_seconds_bucket{quality="standard",le="2"} 1`,
		`tanzin_playback_errors_total{category="decode",quality="original"} 2`,
		`tanzin_telemetry_reports_total{outcome="accepted"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("exposition missing %q", want)
		}
	}
}

func TestNilMetricsNeverPanics(t *testing.T) {
	var metrics *Metrics
	metrics.ObserveRequest("/x", "GET", 200, time.Second)
	metrics.StreamStart("audio")
	metrics.StreamEnd("audio")
	metrics.AddLoginOutcome("ok")
	metrics.SetDependencyUp("postgres", true)
	metrics.ObservePlaybackStartup("original", "direct", 1)
	metrics.AddTelemetryReport(TelemetryRejected)
	metrics.RegisterConversionGauges(func() float64 { return 0 }, func() float64 { return 1 })
	metrics.RegisterDBPool(func() PoolStats { return PoolStats{} })
	if handler := metrics.Handler(); handler == nil {
		t.Fatal("nil metrics must still serve a handler")
	}
}

func TestHandlerExposesRegistry(t *testing.T) {
	metrics := NewMetrics()
	metrics.AddLoginOutcome("ok")
	recorder := httptest.NewRecorder()
	metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "tanzin_logins_total") {
		t.Fatal("registry exposition missing domain metric")
	}
}

func TestParseOTLPEndpoint(t *testing.T) {
	cases := []struct {
		raw      string
		insecure bool
		wantHost string
		wantTLS  bool
	}{
		{raw: "jaeger:4318", insecure: true, wantHost: "jaeger:4318", wantTLS: false},
		{raw: "http://jaeger:4318", insecure: true, wantHost: "jaeger:4318", wantTLS: false},
		{raw: "http://jaeger:4318", insecure: false, wantHost: "jaeger:4318", wantTLS: false},
		{raw: "https://traces.example:4318", insecure: true, wantHost: "traces.example:4318", wantTLS: true},
	}
	for _, tc := range cases {
		host, insecure, err := parseOTLPEndpoint(tc.raw, tc.insecure)
		if err != nil {
			t.Fatalf("parse(%q): %v", tc.raw, err)
		}
		if host != tc.wantHost {
			t.Fatalf("parse(%q) host = %q, want %q", tc.raw, host, tc.wantHost)
		}
		if insecure != !tc.wantTLS {
			t.Fatalf("parse(%q) insecure = %v, want %v", tc.raw, insecure, !tc.wantTLS)
		}
	}
	if _, _, err := parseOTLPEndpoint("http://", true); err == nil {
		t.Fatal("hostless endpoint accepted")
	}
}

// Tracing stays disabled with no endpoint: shutdown succeeds and no provider
// is installed, so the propagator alone cannot affect requests.
func TestInitTracingDisabled(t *testing.T) {
	shutdown, err := InitTracing(context.Background(), TracingOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// An enabled endpoint must install the provider without a resource merge
// error. Regression: merging schema-pinned service attributes onto the SDK
// default resource failed startup with "conflicting Schema URL" the moment
// the SDK's bundled semconv moved past the pinned one (semconv 1.34.0
// against sdk 1.47's 1.43.0 default), so the first live run with
// TANZIN_OTEL_EXPORTER_OTLP_ENDPOINT set crashed at boot. The collector
// need not exist: exporter construction does not dial, which keeps this
// test hermetic.
func TestInitTracingEnabledBuildsProvider(t *testing.T) {
	shutdown, err := InitTracing(context.Background(), TracingOptions{
		Endpoint:       "http://127.0.0.1:4318",
		SampleRatio:    1.0,
		ServiceName:    "tanzin-api-test",
		ServiceVersion: "test",
	})
	if err != nil {
		t.Fatalf("InitTracing with an endpoint failed: %v", err)
	}
	// The exporter may hold a background worker; a short-lived context
	// bounds the flush attempt against the unreachable collector.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = shutdown(ctx) // an unreachable collector must not fail this test
}

// RecordRouteOnSpan must not panic without an active span provider.
func TestRecordRouteOnSpanNoop(t *testing.T) {
	RecordRouteOnSpan(context.Background(), http.MethodGet, "/api/v1/x")
}

func scrape(t *testing.T, metrics *Metrics) string {
	t.Helper()
	recorder := httptest.NewRecorder()
	metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	return recorder.Body.String()
}
