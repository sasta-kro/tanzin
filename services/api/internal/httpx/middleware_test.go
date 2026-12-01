package httpx

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"tanzin/api/internal/observe"
)

// An unmatched request path may carry session or invitation identifiers.
// Telemetry must collapse it to the fixed unmatched label while the local
// request log keeps the bounded raw path for diagnosis.
func TestUnmatchedPathCollapsesInTelemetryOnly(t *testing.T) {
	metrics := observe.NewMetrics()
	logger := slog.New(slog.NewTextHandler(&strings.Builder{}, nil))
	mw := &Middleware{Logger: logger, Metrics: metrics}

	router := chi.NewRouter()
	// Mounted through the router exactly as the server wires it, so the
	// matched pattern is visible on the request the middleware inspects.
	router.Use(mw.Wrap)
	router.Get("/api/v1/me/sessions/{sessionId}", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	stack := http.Handler(router)

	secret := "sess-8f13ab-SECRETID"
	stack.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/me/sessions/"+secret+"?token=SECRETTOKEN", nil))
	// A genuinely unmatched path: no declared route covers it, so its raw
	// form would carry the identifier straight into telemetry.
	stack.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/garbage/"+secret, nil))

	recorder := httptest.NewRecorder()
	metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := recorder.Body.String()
	if strings.Contains(body, secret) || strings.Contains(body, "SECRETTOKEN") {
		t.Errorf("unmatched path material reached the metric labels:\n%s", body)
	}
	if !strings.Contains(body, `route="unmatched"`) {
		t.Errorf("unmatched request did not collapse to the fixed label:\n%s", body)
	}
	if !strings.Contains(body, `route="/api/v1/me/sessions/{sessionId}"`) {
		t.Errorf("matched route template missing from the metric labels:\n%s", body)
	}
}
