// Per-account playlist organization: the parent assignment and custom tags
// stored in Tanzin PostgreSQL, plus the tag-filter resolution that combines
// the entries of matching playlists for playback. The engine keeps owning
// names, entries and revisions; every identifier validated here is checked
// against the mapped owner through the engine first, so foreign and missing
// playlists fail with the uniform 404 of the playlist routes.
package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"unicode/utf8"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/playlistmeta"
	"tanzin/api/internal/problem"
)

const (
	// tagMaxRunes bounds one tag label in Unicode characters.
	tagMaxRunes = 40
	// maxTagsPerPlaylist bounds the tag count of one playlist and the size
	// of one filter selection.
	maxTagsPerPlaylist = 16
)

// combinedTracksLimit is the explicit playback bound of a tag-filtered
// selection. A combination that exceeds it is cut and flagged rather than
// silently dropping tracks. A variable so focused tests can pin the
// truncation behavior without a thousand-entry fixture.
var combinedTracksLimit = 1000

// normalizePlaylistTags trims, bounds and folds the incoming tag list. Tags
// that fold to the same spelling collapse to the first display form, and
// the second return value carries the rejection detail when the list is
// invalid.
func normalizePlaylistTags(raw []string) ([]playlistmeta.Tag, string) {
	if len(raw) > maxTagsPerPlaylist {
		return nil, "A playlist carries at most 16 tags."
	}
	seen := make(map[string]bool, len(raw))
	tags := make([]playlistmeta.Tag, 0, len(raw))
	for _, label := range raw {
		trimmed := strings.TrimSpace(label)
		if runes := utf8.RuneCountInString(trimmed); runes < 1 || runes > tagMaxRunes {
			return nil, "Each tag must be 1 to 40 characters."
		}
		folded := strings.ToLower(trimmed)
		if seen[folded] {
			continue
		}
		seen[folded] = true
		tags = append(tags, playlistmeta.Tag{Display: trimmed, Folded: folded})
	}
	return tags, ""
}

// playlistOrganization is the account metadata projected for response
// building. Stored parent links that no longer resolve to an owned engine
// playlist read as the Library root, so surviving children stay reachable
// after a parent vanished outside Tanzin.
type playlistOrganization struct {
	parents map[string]string
	tags    map[string][]playlistmeta.Tag
}

// loadPlaylistOrganization reads the account's metadata. A nil store (unit
// stubs without PostgreSQL) reads as an unorganized library.
func (h *Handler) loadPlaylistOrganization(ctx context.Context, userID string) (playlistOrganization, error) {
	metas, err := h.meta.Metadata(ctx, userID)
	if err != nil {
		return playlistOrganization{}, err
	}
	org := playlistOrganization{
		parents: make(map[string]string, len(metas)),
		tags:    make(map[string][]playlistmeta.Tag, len(metas)),
	}
	for playlistID, meta := range metas {
		if meta.ParentID != nil {
			org.parents[playlistID] = *meta.ParentID
		}
		org.tags[playlistID] = meta.Tags
	}
	return org, nil
}

// accountPlaylistView is the account-scoped organization context behind
// every organization-aware read: the owned engine playlists in library
// order, the account's organization metadata, and the identifier set of the
// owned playlists that decides whether a stored parent still resolves.
type accountPlaylistView struct {
	owned []navidrome.Playlist
	org   playlistOrganization
	known map[string]bool
}

// loadAccountPlaylistView reads the owned playlist list and the account's
// organization metadata behind one boundary. The read order and the public
// failure mapping stay fixed: an engine failure reads as the library's
// upstream failure, a metadata failure as the organization read failure.
func (h *Handler) loadAccountPlaylistView(w http.ResponseWriter, r *http.Request, session auth.Session) (accountPlaylistView, bool) {
	owned, err := h.ownedPlaylistSummaries(r.Context(), session.Username)
	if err != nil {
		h.writePlaylistUpstreamFailure(w, r, err)
		return accountPlaylistView{}, false
	}
	org, err := h.loadPlaylistOrganization(r.Context(), session.UserID)
	if err != nil {
		h.writeOrganizationReadFailure(w, r, err)
		return accountPlaylistView{}, false
	}
	known := make(map[string]bool, len(owned))
	for _, playlist := range owned {
		known[playlist.ID] = true
	}
	return accountPlaylistView{owned: owned, org: org, known: known}, true
}

// effectiveParent returns the raw parent identifier when it names a known
// owned playlist, and nil otherwise.
func (o playlistOrganization) effectiveParent(playlistID string, known map[string]bool) *string {
	parent, ok := o.parents[playlistID]
	if !ok || !known[parent] || parent == playlistID {
		return nil
	}
	raw := parent
	return &raw
}

// tagDisplays returns the stored tag spellings of one playlist.
func (o playlistOrganization) tagDisplays(playlistID string) []string {
	tags := o.tags[playlistID]
	displays := make([]string, 0, len(tags))
	for _, tag := range tags {
		displays = append(displays, tag.Display)
	}
	return displays
}

// matchesSelection reports whether one playlist's tags satisfy the filter:
// at least one selected label in any mode, every selected label in all
// mode. Matching folds case on both sides.
func (o playlistOrganization) matchesSelection(playlistID string, foldedSelection []string, all bool) bool {
	if len(foldedSelection) == 0 {
		return false
	}
	carried := make(map[string]bool, len(o.tags[playlistID]))
	for _, tag := range o.tags[playlistID] {
		carried[tag.Folded] = true
	}
	for _, folded := range foldedSelection {
		if carried[folded] {
			if !all {
				return true
			}
			continue
		}
		if all {
			return false
		}
	}
	return all
}

// ownedPlaylistSummaries lists the owned engine playlists most recently
// changed first. The engine filters foreign playlists already; the owner
// comparison keeps Tanzin's authorization explicit.
func (h *Handler) ownedPlaylistSummaries(ctx context.Context, username string) ([]navidrome.Playlist, error) {
	playlists, err := h.nav.Playlists(ctx, username)
	if err != nil {
		return nil, err
	}
	owned := make([]navidrome.Playlist, 0, len(playlists))
	for _, playlist := range playlists {
		if playlist.Owner == username {
			owned = append(owned, playlist)
		}
	}
	return owned, nil
}

// toAPIPlaylistSummaryWithOrganization extends the engine summary with the
// account's organization metadata. The known set decides whether a stored
// parent still resolves.
func toAPIPlaylistSummaryWithOrganization(playlist navidrome.Playlist, org playlistOrganization, known map[string]bool) genapi.PlaylistSummary {
	summary := toAPIPlaylistSummary(playlist)
	if parent := org.effectiveParent(playlist.ID, known); parent != nil {
		parentID := toAPIOpaqueID(navidrome.KindPlaylist, *parent)
		summary.ParentId = &parentID
	}
	tags := org.tagDisplays(playlist.ID)
	summary.Tags = &tags
	return summary
}

// writeOrganizationReadFailure reports metadata storage failures, which are
// Tanzin's own database and never an upstream engine problem.
func (h *Handler) writeOrganizationReadFailure(w http.ResponseWriter, r *http.Request, err error) {
	h.logger.ErrorContext(r.Context(), "playlist metadata read failed", slog.Any("error", err))
	problem.Write(w, r, http.StatusInternalServerError, "Playlist organization is unavailable.")
}

// UpdatePlaylistOrganization implements PUT /api/v1/playlists/{id}/organization.
// Engine ownership of both identifiers is verified before any metadata is
// written; the metadata transaction serializes concurrent parent moves and
// refuses cycle-closing assignments without any state change.
func (h *Handler) UpdatePlaylistOrganization(w http.ResponseWriter, r *http.Request, id genapi.OpaquePlaylistId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.PlaylistOrganizationRequest
	if !decodeJSONBody(w, r, &body, maxLibraryBodyBytes) {
		return
	}
	if body.Tags == nil {
		problem.Write(w, r, http.StatusBadRequest, "The request must carry the tags field; an empty array removes every tag.")
		return
	}
	tags, rejection := normalizePlaylistTags(body.Tags)
	if rejection != "" {
		problem.Write(w, r, http.StatusBadRequest, rejection)
		return
	}
	childKind, childEngineID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || childKind != navidrome.KindPlaylist {
		problem.Write(w, r, http.StatusNotFound, "Playlist not found.")
		return
	}
	var parentEngineID *string
	if body.Parent != nil {
		parentKind, engineID, decodeErr := navidrome.DecodeOpaqueID(*body.Parent)
		if decodeErr != nil || parentKind != navidrome.KindPlaylist {
			problem.Write(w, r, http.StatusBadRequest, "The parent is not a valid playlist identifier.")
			return
		}
		if engineID == childEngineID {
			problem.Write(w, r, http.StatusBadRequest, "A playlist cannot be nested under itself.")
			return
		}
		parentEngineID = &engineID
	}
	// Engine ownership of both identifiers is authoritative and checked
	// before any metadata transaction starts.
	child, ok := h.ownedPlaylist(w, r, session, id)
	if !ok {
		return
	}
	if parentEngineID != nil {
		parentOpaque := toAPIOpaqueID(navidrome.KindPlaylist, *parentEngineID)
		if _, ok := h.ownedPlaylist(w, r, session, parentOpaque); !ok {
			return
		}
	}
	if err := h.meta.SetOrganization(r.Context(), session.UserID, child.ID, parentEngineID, tags); err != nil {
		switch {
		case errors.Is(err, playlistmeta.ErrCycle):
			problem.Write(w, r, http.StatusBadRequest, "The chosen parent would create a nesting cycle.")
			return
		case errors.Is(err, playlistmeta.ErrConcurrentOrganization):
			problem.Write(w, r, http.StatusConflict, "The playlist organization changed while saving. Reload and try again.")
			return
		default:
			h.logger.ErrorContext(r.Context(), "playlist metadata write failed", slog.Any("error", err))
			problem.Write(w, r, http.StatusInternalServerError, "Playlist organization is unavailable.")
			return
		}
	}
	detail, ok := h.reloadPlaylist(w, r, session, child.ID)
	if !ok {
		return
	}
	enriched, ok := h.playlistDetailWithOrganization(w, r, session, detail)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, enriched)
}

// playlistDetailWithOrganization decorates an engine playlist detail with
// the effective parent, the stored tags and the direct sub-playlists in
// library order.
func (h *Handler) playlistDetailWithOrganization(w http.ResponseWriter, r *http.Request, session auth.Session, detail navidrome.PlaylistEntries) (genapi.PlaylistDetail, bool) {
	view, ok := h.loadAccountPlaylistView(w, r, session)
	if !ok {
		return genapi.PlaylistDetail{}, false
	}
	enriched := toAPIPlaylistDetail(detail)
	if parent := view.org.effectiveParent(detail.ID, view.known); parent != nil {
		parentID := toAPIOpaqueID(navidrome.KindPlaylist, *parent)
		enriched.ParentId = &parentID
	}
	tags := view.org.tagDisplays(detail.ID)
	enriched.Tags = &tags
	children := make([]genapi.PlaylistSummary, 0)
	for _, playlist := range view.owned {
		if parent := view.org.effectiveParent(playlist.ID, view.known); parent != nil && *parent == detail.ID && playlist.ID != detail.ID {
			children = append(children, toAPIPlaylistSummaryWithOrganization(playlist, view.org, view.known))
		}
	}
	enriched.Children = &children
	return enriched, true
}

// FilterPlaylistsByTag implements POST /api/v1/playlists/tag-filter. The
// selection matches the account's playlists case-insensitively, and the
// combined track list walks the matching playlists in library order,
// keeping each track's first occurrence and stopping at an explicit,
// reported bound.
func (h *Handler) FilterPlaylistsByTag(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.PlaylistTagFilterRequest
	if !decodeJSONBody(w, r, &body, maxLibraryBodyBytes) {
		return
	}
	if body.Tags == nil || len(body.Tags) == 0 {
		problem.Write(w, r, http.StatusBadRequest, "Select at least one tag.")
		return
	}
	normalized, rejection := normalizePlaylistTags(body.Tags)
	if rejection != "" {
		problem.Write(w, r, http.StatusBadRequest, rejection)
		return
	}
	// The decoder accepts any string into the enum type, so an explicit
	// unsupported value is rejected here instead of silently reading as the
	// default mode.
	if body.Match != nil && !body.Match.Valid() {
		problem.Write(w, r, http.StatusBadRequest, "Unsupported match mode.")
		return
	}
	matchAll := body.Match != nil && *body.Match == genapi.PlaylistTagFilterRequestMatchAll

	view, ok := h.loadAccountPlaylistView(w, r, session)
	if !ok {
		return
	}
	foldedSelection := make([]string, 0, len(normalized))
	displays := make([]string, 0, len(normalized))
	for _, tag := range normalized {
		foldedSelection = append(foldedSelection, tag.Folded)
		displays = append(displays, tag.Display)
	}

	matching := make([]genapi.PlaylistSummary, 0)
	tracks := make([]genapi.Track, 0, combinedTracksLimit)
	seenTracks := make(map[string]bool, combinedTracksLimit)
	truncated := false
	for _, playlist := range view.owned {
		if !view.org.matchesSelection(playlist.ID, foldedSelection, matchAll) {
			continue
		}
		if truncated {
			// The bound was reached: the remaining matches are listed
			// without another engine read.
			matching = append(matching, toAPIPlaylistSummaryWithOrganization(playlist, view.org, view.known))
			continue
		}
		detail, err := h.nav.PlaylistDetail(r.Context(), session.Username, playlist.ID)
		if err != nil {
			h.writePlaylistUpstreamFailure(w, r, err)
			return
		}
		// The summary listing already filtered by owner, but the detail is
		// the authoritative read: a playlist whose ownership changed between
		// the two reads is no longer the listener's to combine.
		if detail.Owner != session.Username {
			continue
		}
		matching = append(matching, toAPIPlaylistSummaryWithOrganization(playlist, view.org, view.known))
		for _, song := range detail.Entries {
			if seenTracks[song.ID] {
				continue
			}
			if len(tracks) >= combinedTracksLimit {
				truncated = true
				break
			}
			seenTracks[song.ID] = true
			tracks = append(tracks, toAPITrack(song))
		}
	}
	matchMode := genapi.PlaylistTagFilterResultMatchAny
	if matchAll {
		matchMode = genapi.PlaylistTagFilterResultMatchAll
	}
	writeJSON(w, http.StatusOK, genapi.PlaylistTagFilterResult{
		Match:      matchMode,
		Tags:       displays,
		Playlists:  matching,
		Tracks:     tracks,
		TrackCount: len(tracks),
		Limit:      combinedTracksLimit,
		Truncated:  truncated,
	})
}
