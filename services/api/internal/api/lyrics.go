package api

import (
	"log/slog"
	"net/http"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
)

// GetTrackLyrics implements GET /api/v1/tracks/{id}/lyrics. Lyric content is
// engine-held untrusted text: it arrives already sanitized by the adapter
// (bounded, plain text, ordered) and reaches clients as JSON text values that
// must be rendered as text, never as markup.
func (h *Handler) GetTrackLyrics(w http.ResponseWriter, r *http.Request, id genapi.OpaqueTrackId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}

	kind, rawID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || kind != navidrome.KindTrack {
		// Malformed and unknown identifiers fail the same way.
		problem.Write(w, r, http.StatusNotFound, "Track not found.")
		return
	}

	lyrics, err := h.nav.Lyrics(r.Context(), session.Username, rawID)
	if err != nil {
		if subErr := navidrome.ParseSubsonicError(err); subErr != nil && subErr.Code == navidromeSubsonicCodeDataNotFound {
			problem.Write(w, r, http.StatusNotFound, "Track not found.")
			return
		}
		h.logger.ErrorContext(r.Context(), "lyrics resolution failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return
	}

	lines := make([]genapi.LyricsLine, 0, len(lyrics.Lines))
	for _, line := range lyrics.Lines {
		entry := genapi.LyricsLine{Text: line.Text}
		if lyrics.Synced {
			start := line.StartMs
			entry.StartMs = &start
		}
		lines = append(lines, entry)
	}

	writeJSON(w, http.StatusOK, genapi.Lyrics{Synced: lyrics.Synced, Lines: lines})
}
