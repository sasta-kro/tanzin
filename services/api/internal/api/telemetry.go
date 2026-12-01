package api

import (
	"encoding/json"
	"net/http"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/observe"
	"tanzin/api/internal/problem"
)

// maxTelemetryBodyBytes bounds one aggregate browser telemetry batch. The
// schema caps arrays and counts well below this, so the reader bound is a
// second line of defense against unbounded payloads.
const maxTelemetryBodyBytes = 8 << 10

// ReportPlaybackTelemetry implements POST /api/v1/telemetry/playback. It
// aggregates coarse browser playback signals into the service metrics with
// bounded labels. Reports are never persisted, never attributed to an
// account, and a malformed report is silently dropped: telemetry must never
// surface in the player or inflate metrics.
func (h *Handler) ReportPlaybackTelemetry(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.requireSession(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}

	clientAddr := httpx.ClientAddrFromContext(r.Context())
	if allowed, retryAfter := h.telemetryLimiter.Allow(clientAddr); !allowed {
		w.Header().Set("Retry-After", formatSeconds(retryAfter))
		problem.Write(w, r, http.StatusTooManyRequests, "Too many telemetry reports. Try again later.")
		return
	}

	var body genapi.ReportPlaybackTelemetryJSONRequestBody
	r.Body = http.MaxBytesReader(w, r.Body, maxTelemetryBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		// Drop malformed reports without an error payload: an upgraded client
		// and an older server must not turn telemetry into user-visible
		// failures. The response mirrors the accepted answer so clients do
		// not retry a permanently rejected shape.
		h.metrics.AddTelemetryReport(observe.TelemetryRejected)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if !body.Quality.Valid() {
		h.metrics.AddTelemetryReport(observe.TelemetryRejected)
		w.WriteHeader(http.StatusNoContent)
		return
	}

	quality := string(body.Quality)
	if body.StartupMs != nil {
		h.metrics.ObservePlaybackStartup(quality, deliveryLabel(body.Delivery), float64(*body.StartupMs)/1000)
	}
	if body.Stalls != nil {
		h.metrics.AddPlaybackStalls(quality, float64(*body.Stalls))
	}
	if body.StallMs != nil {
		// One batch may carry several stalls; the duration histogram stays
		// meaningful by recording the average stall length of the batch.
		stalls := float64(*body.Stalls)
		if stalls < 1 {
			stalls = 1
		}
		h.metrics.ObservePlaybackStall(quality, float64(*body.StallMs)/1000/stalls)
	}
	if body.Errors != nil {
		for _, entry := range *body.Errors {
			if entry.Category.Valid() {
				h.metrics.AddPlaybackError(string(entry.Category), quality, float64(entry.Count))
			}
		}
	}
	h.metrics.AddTelemetryReport(observe.TelemetryAccepted)

	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

// deliveryLabel bounds the delivery label of startup observations.
func deliveryLabel(delivery *genapi.PlaybackTelemetryReportDelivery) string {
	if delivery == nil || !delivery.Valid() {
		return "unknown"
	}
	return string(*delivery)
}
