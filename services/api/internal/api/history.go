// Listening history endpoints. Play events are Tanzin-owned PostgreSQL
// state, scoped to the signed-in account, and never touch the engine. The
// report endpoint enforces the qualifying threshold on the server so a
// preload, seek or skipped play can never become an event, and deduplicates
// retries by the client's occurrence identifier.
package api

import (
	"log/slog"
	"net/http"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/history"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
)

const (
	// A qualifying occurrence has actually played for the shorter of 30
	// seconds or half the track duration. Half is computed with integer
	// division in whole milliseconds, which the web player mirrors exactly.
	qualifyingThresholdMaxMs = 30000
	// Contract default page size for history reads.
	historyDefaultLimit = 50
	// Reports slightly above the source duration are possible because the
	// browser's decoded duration and the engine's tagged duration can differ
	// by a fraction of a second and the client's accumulation window is up
	// to two seconds wide. Anything beyond that slack is impossible playback
	// and is rejected.
	listenedSlackMs = 5000
)

// qualifyingThresholdMs is the shared threshold rule for the web player and
// this report validation.
func qualifyingThresholdMs(durationMs int) int {
	if durationMs <= 0 {
		return qualifyingThresholdMaxMs
	}
	half := durationMs / 2
	if half < qualifyingThresholdMaxMs {
		return half
	}
	return qualifyingThresholdMaxMs
}

// ListMyHistory implements GET /api/v1/me/history.
func (h *Handler) ListMyHistory(w http.ResponseWriter, r *http.Request, params genapi.ListMyHistoryParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	limitRaw := params.Limit
	if limitRaw == nil {
		defaultHistoryLimit := historyDefaultLimit
		limitRaw = &defaultHistoryLimit
	}
	limit, offset, ok := boundedListParams(limitRaw, params.Offset)
	if !ok {
		problem.Write(w, r, http.StatusBadRequest, "Limit must be a positive integer and offset must not be negative.")
		return
	}
	events, err := h.history.List(r.Context(), session.UserID, limit, offset)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "history read failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "History unavailable.")
		return
	}
	list := make([]genapi.PlaybackEvent, 0, len(events))
	for _, event := range events {
		list = append(list, toAPIPlaybackEvent(event))
	}
	writeJSON(w, http.StatusOK, genapi.HistoryResponse{Events: list})
}

// RecordPlaybackEvent implements POST /api/v1/playback/events.
func (h *Handler) RecordPlaybackEvent(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.RecordPlaybackEventJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLoginBodyBytes) {
		return
	}
	// The common decoder maps an omitted UUID field to the zero value; a
	// report without an occurrence identifier would otherwise be accepted
	// and stored before any validation could reject its retries.
	if uuid.UUID(body.OccurrenceId) == uuid.Nil {
		problem.Write(w, r, http.StatusBadRequest, "The occurrence identifier is required.")
		return
	}
	// The session identity stays authoritative: the reported account only
	// guards against a stale tab whose shared cookie now belongs to another
	// listener. A zero account is a malformed report; a mismatched one is
	// refused without any storage or upstream call.
	if uuid.UUID(body.AccountId) == uuid.Nil {
		problem.Write(w, r, http.StatusBadRequest, "The reporting account is required.")
		return
	}
	if uuid.UUID(body.AccountId).String() != session.UserID {
		problem.Write(w, r, http.StatusForbidden, "The report does not match the signed-in account.")
		return
	}

	kind, engineID, err := navidrome.DecodeOpaqueID(string(body.TrackId))
	if err != nil || kind != navidrome.KindTrack {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}
	song, err := h.nav.TrackDetail(r.Context(), session.Username, engineID)
	if err != nil {
		// The catalog reference for history comes from the engine, so an
		// unknown track fails here and nothing is stored.
		if isEngineDataNotFound(err) {
			problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
			return
		}
		h.logger.WarnContext(r.Context(), "playback event track lookup failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return
	}

	threshold := qualifyingThresholdMs(song.DurationMs)
	if int(body.ListenedMs) < threshold {
		problem.Write(w, r, http.StatusBadRequest, "The reported playback time does not meet the qualifying threshold for this track.")
		return
	}
	if int(body.ListenedMs) > song.DurationMs+listenedSlackMs {
		problem.Write(w, r, http.StatusBadRequest, "The reported playback time exceeds the track duration.")
		return
	}

	occurrenceID := uuid.UUID(body.OccurrenceId).String()
	event, created, err := h.history.Record(r.Context(), session.UserID, history.RecordInput{
		OccurrenceID: occurrenceID,
		Snapshot: history.Snapshot{
			TrackID:    string(body.TrackId),
			Title:      song.Title,
			Artist:     song.Artist,
			Album:      song.Album,
			DurationMs: song.DurationMs,
		},
		ListenedMs: int(body.ListenedMs),
	})
	if err != nil {
		h.logger.ErrorContext(r.Context(), "playback event store failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "History unavailable.")
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, toAPIPlaybackEvent(event))
}

func toAPIPlaybackEvent(event history.Event) genapi.PlaybackEvent {
	occurrenceID, err := uuid.Parse(event.OccurrenceID)
	if err != nil {
		// Stored occurrence identifiers always arrive from a UUID-typed
		// request field; an unparseable value cannot be represented in the
		// contract, so it degrades to the zero UUID rather than failing the
		// whole history read.
		occurrenceID = uuid.Nil
	}
	track := genapi.Track{
		Id:         genapi.OpaqueId(event.Track.TrackID),
		Title:      event.Track.Title,
		Artist:     event.Track.Artist,
		Album:      event.Track.Album,
		DurationMs: event.Track.DurationMs,
	}
	return genapi.PlaybackEvent{
		OccurrenceId: openapi_types.UUID(occurrenceID),
		OccurredAt:   event.OccurredAt,
		Track:        track,
		ListenedMs:   event.ListenedMs,
	}
}
