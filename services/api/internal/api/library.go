// Private library endpoints: playlists and liked tracks. The engine holds
// the state; these handlers authorize against the mapped owner, translate
// shapes and translate engine failures into the public contract. Every
// playlist failure for a foreign or unknown playlist is the same 404, so
// other accounts' playlists are neither readable nor enumerable.
package api

import (
	"log/slog"
	"net/http"
	"unicode/utf8"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
)

const (
	playlistNameMaxRunes = 100
	// Contract bound for one replacement. The body bound must admit 1000
	// encoded identifiers plus their JSON framing.
	playlistEntryMax    = 1000
	maxLibraryBodyBytes = 1 << 20
)

// isEngineDataNotFound reports whether the engine answered its
// data-not-found code, which covers unknown playlists and unknown tracks,
// including tracks referenced by a playlist edit.
func isEngineDataNotFound(err error) bool {
	subErr := navidrome.ParseSubsonicError(err)
	return subErr != nil && subErr.Code == navidromeSubsonicCodeDataNotFound
}

// writePlaylistUpstreamFailure maps an engine failure on a library
// operation: data-not-found becomes 404, everything else stays a sanitized
// 502 after logging.
func (h *Handler) writePlaylistUpstreamFailure(w http.ResponseWriter, r *http.Request, err error) {
	if isEngineDataNotFound(err) {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}
	h.logger.WarnContext(r.Context(), "library request failed", slog.Any("error", err))
	problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
}

// toAPIPlaylistSummary maps an engine playlist to the public summary shape.
func toAPIPlaylistSummary(playlist navidrome.Playlist) genapi.PlaylistSummary {
	return genapi.PlaylistSummary{
		Id:         toAPIOpaqueID(navidrome.KindPlaylist, playlist.ID),
		Name:       playlist.Name,
		TrackCount: playlist.TrackCount,
		Revision:   genapi.Revision(navidrome.PlaylistRevision(playlist.Changed)),
		UpdatedAt:  playlist.Changed,
	}
}

// toAPIPlaylistDetail maps an engine playlist with entries to the public
// detail shape, preserving every occurrence in play order.
func toAPIPlaylistDetail(detail navidrome.PlaylistEntries) genapi.PlaylistDetail {
	tracks := make([]genapi.Track, 0, len(detail.Entries))
	for _, song := range detail.Entries {
		tracks = append(tracks, toAPITrack(song))
	}
	return genapi.PlaylistDetail{
		Id:         toAPIOpaqueID(navidrome.KindPlaylist, detail.ID),
		Name:       detail.Name,
		TrackCount: detail.TrackCount,
		Revision:   genapi.Revision(navidrome.PlaylistRevision(detail.Changed)),
		UpdatedAt:  detail.Changed,
		Tracks:     tracks,
	}
}

// ListPlaylists implements GET /api/v1/playlists.
func (h *Handler) ListPlaylists(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	playlists, err := h.nav.Playlists(r.Context(), session.Username)
	if err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	owned := make([]genapi.PlaylistSummary, 0, len(playlists))
	for _, playlist := range playlists {
		// The engine filters foreign playlists already; the owner comparison
		// keeps Tanzin's authorization explicit.
		if playlist.Owner != session.Username {
			continue
		}
		owned = append(owned, toAPIPlaylistSummary(playlist))
	}
	writeJSON(w, http.StatusOK, genapi.PlaylistList{Playlists: owned})
}

// CreatePlaylist implements POST /api/v1/playlists.
func (h *Handler) CreatePlaylist(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.CreatePlaylistJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLoginBodyBytes) {
		return
	}
	if runes := utf8.RuneCountInString(body.Name); runes < 1 || runes > playlistNameMaxRunes {
		problem.Write(w, r, http.StatusBadRequest, "Playlist name must be 1 to 100 characters.")
		return
	}

	created, err := h.nav.CreatePlaylist(r.Context(), session.Username, body.Name)
	if err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	detail, ok := h.reloadPlaylist(w, r, session, created.ID)
	if !ok {
		return
	}
	writeJSON(w, http.StatusCreated, toAPIPlaylistDetail(detail))
}

// ownedPlaylist loads one playlist, applies the mapped-owner authorization
// and maps failures: unknown, foreign and malformed identifiers all fail
// with 404.
func (h *Handler) ownedPlaylist(w http.ResponseWriter, r *http.Request, session auth.Session, rawID genapi.OpaquePlaylistId) (navidrome.PlaylistEntries, bool) {
	kind, engineID, err := navidrome.DecodeOpaqueID(string(rawID))
	if err != nil || kind != navidrome.KindPlaylist {
		problem.Write(w, r, http.StatusNotFound, "Playlist not found.")
		return navidrome.PlaylistEntries{}, false
	}
	detail, err := h.nav.PlaylistDetail(r.Context(), session.Username, engineID)
	if err != nil {
		if isEngineDataNotFound(err) {
			problem.Write(w, r, http.StatusNotFound, "Playlist not found.")
			return navidrome.PlaylistEntries{}, false
		}
		h.logger.WarnContext(r.Context(), "playlist read failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return navidrome.PlaylistEntries{}, false
	}
	if detail.Owner != session.Username {
		problem.Write(w, r, http.StatusNotFound, "Playlist not found.")
		return navidrome.PlaylistEntries{}, false
	}
	return detail, true
}

// revisionMatches reports whether the client's observed revision still
// matches the playlist state. An absent revision skips the check, which
// keeps single-writer clients simple without weakening protection: every
// multi-surface edit carries the revision it read.
func revisionMatches(detail navidrome.PlaylistEntries, revision *genapi.Revision) bool {
	if revision == nil {
		return true
	}
	return string(*revision) == navidrome.PlaylistRevision(detail.Changed)
}

// GetPlaylist implements GET /api/v1/playlists/{id}.
func (h *Handler) GetPlaylist(w http.ResponseWriter, r *http.Request, id genapi.OpaquePlaylistId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	detail, ok := h.ownedPlaylist(w, r, session, id)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, toAPIPlaylistDetail(detail))
}

// RenamePlaylist implements PATCH /api/v1/playlists/{id}.
func (h *Handler) RenamePlaylist(w http.ResponseWriter, r *http.Request, id genapi.OpaquePlaylistId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.RenamePlaylistJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLoginBodyBytes) {
		return
	}
	if runes := utf8.RuneCountInString(body.Name); runes < 1 || runes > playlistNameMaxRunes {
		problem.Write(w, r, http.StatusBadRequest, "Playlist name must be 1 to 100 characters.")
		return
	}
	detail, ok := h.ownedPlaylist(w, r, session, id)
	if !ok {
		return
	}
	if !revisionMatches(detail, body.Revision) {
		problem.Write(w, r, http.StatusConflict, "The playlist changed since it was read. Reload it and reapply.")
		return
	}
	if err := h.nav.RenamePlaylist(r.Context(), session.Username, detail.ID, body.Name); err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	updated, ok := h.reloadPlaylist(w, r, session, detail.ID)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, toAPIPlaylistDetail(updated))
}

// SetPlaylistTracks implements PUT /api/v1/playlists/{id}/tracks. The edit
// replaces the whole ordered entry list, so add, remove and reorder all
// arrive as one new order. Every track identifier is resolved before the
// replacement is relayed because the engine silently drops unrecognized
// identifiers, which would empty the playlist instead of failing.
func (h *Handler) SetPlaylistTracks(w http.ResponseWriter, r *http.Request, id genapi.OpaquePlaylistId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.SetPlaylistTracksJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLibraryBodyBytes) {
		return
	}
	detail, ok := h.ownedPlaylist(w, r, session, id)
	if !ok {
		return
	}
	if !revisionMatches(detail, body.Revision) {
		problem.Write(w, r, http.StatusConflict, "The playlist changed since it was read. Reload it and reapply.")
		return
	}
	if len(body.TrackIds) > playlistEntryMax {
		problem.Write(w, r, http.StatusBadRequest, "A playlist holds at most 1000 entries.")
		return
	}

	trackIDs := make([]string, 0, len(body.TrackIds))
	resolved := make(map[string]bool, len(body.TrackIds))
	for _, trackID := range body.TrackIds {
		kind, engineID, err := navidrome.DecodeOpaqueID(string(trackID))
		if err != nil || kind != navidrome.KindTrack {
			problem.Write(w, r, http.StatusBadRequest, "A track in the list is not a valid track identifier.")
			return
		}
		trackIDs = append(trackIDs, engineID)
		if resolved[engineID] {
			continue
		}
		resolved[engineID] = true
		if _, err := h.nav.TrackDetail(r.Context(), session.Username, engineID); err != nil {
			// An unrecognized identifier would empty the playlist on the
			// engine side, so the whole replacement fails closed first.
			if isEngineDataNotFound(err) {
				problem.Write(w, r, http.StatusBadRequest, "A track in the list is unknown to the catalog. Nothing was changed.")
				return
			}
			h.writePlaylistUpstreamFailure(w, r, err)
			return
		}
	}

	if err := h.nav.ReplacePlaylistEntries(r.Context(), session.Username, detail.ID, trackIDs); err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	updated, ok := h.reloadPlaylist(w, r, session, detail.ID)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, toAPIPlaylistDetail(updated))
}

// DeletePlaylist implements DELETE /api/v1/playlists/{id}.
func (h *Handler) DeletePlaylist(w http.ResponseWriter, r *http.Request, id genapi.OpaquePlaylistId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	detail, ok := h.ownedPlaylist(w, r, session, id)
	if !ok {
		return
	}
	if err := h.nav.DeletePlaylist(r.Context(), session.Username, detail.ID); err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// reloadPlaylist re-reads the authoritative state after a successful
// mutation so responses always carry the engine's current revision and
// order, never an extrapolation.
func (h *Handler) reloadPlaylist(w http.ResponseWriter, r *http.Request, session auth.Session, engineID string) (navidrome.PlaylistEntries, bool) {
	updated, err := h.nav.PlaylistDetail(r.Context(), session.Username, engineID)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "playlist reload after mutation failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return navidrome.PlaylistEntries{}, false
	}
	return updated, true
}

// ListLikedTracks implements GET /api/v1/me/likes.
func (h *Handler) ListLikedTracks(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	songs, err := h.nav.LikedTracks(r.Context(), session.Username)
	if err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	tracks := make([]genapi.Track, 0, len(songs))
	for _, song := range songs {
		tracks = append(tracks, toAPITrack(song))
	}
	writeJSON(w, http.StatusOK, genapi.LikeList{Tracks: tracks})
}

// LikeTrack implements PUT /api/v1/me/likes/{trackId}. Liking an unknown
// track fails with 404 so the liked list cannot carry dangling entries.
func (h *Handler) LikeTrack(w http.ResponseWriter, r *http.Request, trackId genapi.LikeTrackId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	kind, engineID, err := navidrome.DecodeOpaqueID(string(trackId))
	if err != nil || kind != navidrome.KindTrack {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}
	if _, err := h.nav.TrackDetail(r.Context(), session.Username, engineID); err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	if err := h.nav.LikeTrack(r.Context(), session.Username, engineID); err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// UnlikeTrack implements DELETE /api/v1/me/likes/{trackId}. Unliking a
// track that is not liked, or an identifier that cannot resolve, is the
// same successful no-op.
func (h *Handler) UnlikeTrack(w http.ResponseWriter, r *http.Request, trackId genapi.LikeTrackId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	kind, engineID, err := navidrome.DecodeOpaqueID(string(trackId))
	if err != nil || kind != navidrome.KindTrack {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err := h.nav.UnlikeTrack(r.Context(), session.Username, engineID); err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
