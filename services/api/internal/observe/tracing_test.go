package observe

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

// installTestTracing wires the package's global tracer and propagator to an
// in-memory recorder so span attributes can be asserted exactly as an
// exporter would receive them.
func installTestTracing(t *testing.T) *tracetest.SpanRecorder {
	t.Helper()
	recorder := tracetest.NewSpanRecorder()
	otel.SetTracerProvider(sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder)))
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))
	return recorder
}

// spanStrings renders every attribute and event value of a span so a single
// Contains check can prove secret material is absent from the whole export.
func spanStrings(span sdktrace.ReadOnlySpan) string {
	var b strings.Builder
	b.WriteString(span.Name())
	for _, kv := range span.Attributes() {
		b.WriteString(" ")
		b.WriteString(string(kv.Key))
		b.WriteString("=")
		b.WriteString(kv.Value.Emit())
	}
	for _, ev := range span.Events() {
		b.WriteString(" ")
		b.WriteString(ev.Name)
		for _, kv := range ev.Attributes {
			b.WriteString(" ")
			b.WriteString(string(kv.Key))
			b.WriteString("=")
			b.WriteString(kv.Value.Emit())
		}
	}
	return b.String()
}

// The server span must carry the route template and bounded method, never
// the raw target, its identifiers or the query string.
func TestTracingMiddlewareDropsRawTargetAndQuery(t *testing.T) {
	recorder := installTestTracing(t)
	secretID := "sess-3f1c9d2e-SECRET"
	secretQuery := "token=SECRETTOKEN&marker=marker4242"

	handler := TracingMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		RecordRouteOnSpan(r.Context(), http.MethodGet, "/api/v1/me/sessions/{sessionId}")
		w.WriteHeader(http.StatusUnauthorized)
	}))
	req := httptest.NewRequest(http.MethodGet, "http://api:8080/api/v1/me/sessions/"+secretID+"?"+secretQuery, nil)
	handler.ServeHTTP(httptest.NewRecorder(), req)

	ended := recorder.Ended()
	if len(ended) != 1 {
		t.Fatalf("want 1 span, got %d", len(ended))
	}
	span := ended[0]
	if span.Name() != "GET /api/v1/me/sessions/{sessionId}" {
		t.Errorf("span name %q is not the route template", span.Name())
	}
	dump := spanStrings(span)
	if strings.Contains(dump, secretID) || strings.Contains(dump, "SECRETTOKEN") || strings.Contains(dump, "marker4242") {
		t.Errorf("span leaked raw request material: %s", dump)
	}
	if !strings.Contains(dump, "http.request.method=GET") {
		t.Errorf("span lacks the bounded method attribute: %s", dump)
	}
	if !strings.Contains(dump, "http.route=/api/v1/me/sessions/{sessionId}") {
		t.Errorf("span lacks the route template attribute: %s", dump)
	}
}

// The upstream span keeps the fixed endpoint path and the bounded method but
// drops the query, where engine credentials travel, and propagates W3C
// context downstream.
func TestTraceTransportScrubsUpstreamQuery(t *testing.T) {
	recorder := installTestTracing(t)
	var propagated string

	transport := TraceTransport(roundTripperFunc(func(r *http.Request) (*http.Response, error) {
		propagated = r.Header.Get("traceparent")
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(""))}, nil
	}))

	req, err := http.NewRequest(http.MethodGet, "http://navidrome:4533/rest/stream?u=tanzin&t=SECRETCRED&c=tanzin-api&id=m9", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := transport.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	ended := recorder.Ended()
	if len(ended) != 1 {
		t.Fatalf("want 1 span, got %d", len(ended))
	}
	dump := spanStrings(ended[0])
	if strings.Contains(dump, "SECRETCRED") || strings.Contains(dump, "u=tanzin") {
		t.Errorf("upstream span leaked credentials: %s", dump)
	}
	if !strings.Contains(dump, "url.path=/rest/stream") {
		t.Errorf("upstream span lacks the endpoint path: %s", dump)
	}
	if !strings.Contains(dump, "http.request.method=GET") {
		t.Errorf("upstream span lacks the bounded method: %s", dump)
	}
	if propagated == "" {
		t.Error("trace context was not propagated to the upstream request")
	}
}

// Upstream transport errors embed the full credential-bearing URL in their
// message; the recorded error event must have the URL collapsed.
func TestTraceTransportScrubsErrorURLs(t *testing.T) {
	recorder := installTestTracing(t)
	credURL := "http://navidrome:4533/rest/stream?u=tanzin&t=SECRETCRED&salt=abc"
	transport := TraceTransport(roundTripperFunc(func(r *http.Request) (*http.Response, error) {
		return nil, &url.Error{Op: "Get", URL: credURL, Err: errors.New("dial tcp: connection refused")}
	}))
	req, err := http.NewRequest(http.MethodGet, credURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := transport.RoundTrip(req); err == nil {
		t.Fatal("transport error was swallowed")
	}

	ended := recorder.Ended()
	if len(ended) != 1 {
		t.Fatalf("want 1 span, got %d", len(ended))
	}
	dump := spanStrings(ended[0])
	if strings.Contains(dump, "SECRETCRED") || strings.Contains(dump, "navidrome:4533") {
		t.Errorf("error event leaked the credential-bearing URL: %s", dump)
	}
	if !strings.Contains(dump, "[url]") || !strings.Contains(dump, "connection refused") {
		t.Errorf("error event lost the diagnostic category: %s", dump)
	}
}

// A hostile method verb must collapse to a fixed label in spans and metrics.
func TestBoundMethod(t *testing.T) {
	for input, want := range map[string]string{
		"GET":     "GET",
		"post":    "POST",
		"EVIL":    "other",
		"":        "other",
		"a b c d": "other",
	} {
		if got := BoundMethod(input); got != want {
			t.Errorf("BoundMethod(%q) = %q, want %q", input, got, want)
		}
	}
	m := NewMetrics()
	m.ObserveRequest("/x", "EVILVERB", 200, 0)
	body := scrape(t, m)
	if !strings.Contains(body, `tanzin_http_requests_total{method="other",route="/x",status="2xx"} 1`) {
		t.Errorf("unbounded method reached the metric labels:\n%s", body)
	}
}
