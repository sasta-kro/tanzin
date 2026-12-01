package api

import (
	"context"
	"log/slog"
	"net/http"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
)

const (
	catalogListMax   = 200
	catalogOffsetMax = 100000
	artworkSizeMin   = 16
	artworkSizeMax   = 1024
)

// boundedListParams applies the shared bounded-pagination clamps: a missing
// limit uses the bound, values above the bound are clamped, and only a
// non-positive limit or a negative offset is a client error.
func boundedListParams(rawLimit, rawOffset *int) (limit, offset int, ok bool) {
	limit = catalogListMax
	if rawLimit != nil {
		if *rawLimit < 1 {
			return 0, 0, false
		}
		limit = *rawLimit
	}
	if limit > catalogListMax {
		limit = catalogListMax
	}
	offset, ok = boundedListOffset(rawOffset)
	if !ok {
		return 0, 0, false
	}
	return limit, offset, true
}

// writeCatalogUpstreamFailure maps an engine failure on a catalog read. The
// engine answers requests for missing resources with its data-not-found code,
// which becomes 404; every other engine failure stays a sanitized 502.
func (h *Handler) writeCatalogUpstreamFailure(w http.ResponseWriter, r *http.Request, err error) {
	if subErr := navidrome.ParseSubsonicError(err); subErr != nil && subErr.Code == navidromeSubsonicCodeDataNotFound {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}
	h.logger.WarnContext(r.Context(), "catalog request failed", slog.Any("error", err))
	problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
}

// boundedListOffset validates the shared continuation offset: missing uses
// zero, negative values are a client error. Upper bounds come from the
// contract schema and are additionally clamped defensively.
func boundedListOffset(raw *int) (int, bool) {
	offset := 0
	if raw != nil {
		if *raw < 0 {
			return 0, false
		}
		offset = *raw
	}
	if offset > catalogOffsetMax {
		offset = catalogOffsetMax
	}
	return offset, true
}

// ListArtists implements GET /api/v1/artists.
func (h *Handler) ListArtists(w http.ResponseWriter, r *http.Request, params genapi.ListArtistsParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	limit, offset, ok := boundedListParams(params.Limit, params.Offset)
	if !ok {
		problem.Write(w, r, http.StatusBadRequest, "Limit must be a positive integer and offset must not be negative.")
		return
	}

	artists, err := h.nav.Artists(r.Context(), session.Username, limit, offset)
	if err != nil {
		h.writeCatalogUpstreamFailure(w, r, err)
		return
	}
	result := make([]genapi.Artist, 0, len(artists))
	for _, artist := range artists {
		result = append(result, toAPIArtist(artist.Artist))
	}
	writeJSON(w, http.StatusOK, genapi.ArtistList{Artists: result})
}

// GetArtist implements GET /api/v1/artists/{id}.
func (h *Handler) GetArtist(w http.ResponseWriter, r *http.Request, id genapi.OpaqueArtistId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	kind, rawID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || kind != navidrome.KindArtist {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}

	detail, albums, err := h.nav.ArtistDetail(r.Context(), session.Username, rawID)
	if err != nil {
		h.writeCatalogUpstreamFailure(w, r, err)
		return
	}
	apiAlbums := make([]genapi.Album, 0, len(albums))
	for _, album := range albums {
		apiAlbums = append(apiAlbums, toAPIAlbum(album.Album))
	}
	writeJSON(w, http.StatusOK, genapi.ArtistDetail{
		Id:     toAPIOpaqueID(navidrome.KindArtist, detail.ID),
		Name:   detail.Name,
		Albums: apiAlbums,
	})
}

// ListAlbums implements GET /api/v1/albums.
func (h *Handler) ListAlbums(w http.ResponseWriter, r *http.Request, params genapi.ListAlbumsParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	sort := genapi.Alphabetical
	if params.Sort != nil {
		if !params.Sort.Valid() {
			problem.Write(w, r, http.StatusBadRequest, "Unsupported album sort.")
			return
		}
		sort = *params.Sort
	}
	limit, offset, ok := boundedListParams(params.Limit, params.Offset)
	if !ok {
		problem.Write(w, r, http.StatusBadRequest, "Limit must be a positive integer and offset must not be negative.")
		return
	}

	albums, err := h.nav.Albums(r.Context(), session.Username, string(sort), limit, offset)
	if err != nil {
		h.writeCatalogUpstreamFailure(w, r, err)
		return
	}
	result := make([]genapi.Album, 0, len(albums))
	for _, album := range albums {
		result = append(result, toAPIAlbum(album.Album))
	}
	writeJSON(w, http.StatusOK, genapi.AlbumList{Albums: result})
}

// GetAlbum implements GET /api/v1/albums/{id}.
func (h *Handler) GetAlbum(w http.ResponseWriter, r *http.Request, id genapi.OpaqueAlbumId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	kind, rawID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || kind != navidrome.KindAlbum {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}

	album, songs, err := h.nav.AlbumDetail(r.Context(), session.Username, rawID)
	if err != nil {
		h.writeCatalogUpstreamFailure(w, r, err)
		return
	}
	tracks := make([]genapi.Track, 0, len(songs))
	for _, song := range songs {
		tracks = append(tracks, toAPITrack(song))
	}
	writeJSON(w, http.StatusOK, genapi.AlbumDetail{
		Id:       toAPIOpaqueID(navidrome.KindAlbum, album.ID),
		Name:     album.Name,
		Artist:   album.Artist,
		ArtistId: optionalArtistID(album.ArtistID),
		Year:     optionalYear(album.Year),
		Tracks:   tracks,
	})
}

// GetTrack implements GET /api/v1/tracks/{id}.
func (h *Handler) GetTrack(w http.ResponseWriter, r *http.Request, id genapi.OpaqueTrackId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	kind, rawID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || kind != navidrome.KindTrack {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}

	song, err := h.nav.TrackDetail(r.Context(), session.Username, rawID)
	if err != nil {
		h.writeCatalogUpstreamFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, toAPITrack(song))
}

// GetArtwork implements GET /api/v1/media/artwork/{id}. Artwork delivery
// shares the streaming media boundary: session authorization, identity-header
// upstream requests, private cache headers and sanitized upstream failures.
func (h *Handler) GetArtwork(w http.ResponseWriter, r *http.Request, id genapi.OpaqueArtworkId, params genapi.GetArtworkParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	kind, rawID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || (kind != navidrome.KindArtist && kind != navidrome.KindAlbum) {
		problem.Write(w, r, http.StatusNotFound, "Catalog entry not found.")
		return
	}
	size := 0
	if params.Size != nil {
		size = *params.Size
		if size < artworkSizeMin {
			size = artworkSizeMin
		}
		if size > artworkSizeMax {
			size = artworkSizeMax
		}
	}

	upstreamReq, err := h.nav.NewCoverArtRequest(r.Context(), session.Username, rawID, size)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "artwork request construction failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return
	}
	h.metrics.StreamStart("artwork")
	defer h.metrics.StreamEnd("artwork")
	h.artwork.proxy.ServeHTTP(w, r.WithContext(contextWithUpstreamRequest(r.Context(), upstreamReq)))
}

// toAPITrack maps an engine song to the public track shape.
func toAPITrack(song navidrome.Song) genapi.Track {
	track := genapi.Track{
		Id:         toAPIOpaqueID(navidrome.KindTrack, song.ID),
		Title:      song.Title,
		Artist:     song.Artist,
		Album:      song.Album,
		DurationMs: song.DurationMs,
	}
	track.ArtistId = optionalArtistID(song.ArtistID)
	track.AlbumId = optionalAlbumID(song.AlbumID)
	if song.Track > 0 {
		track.TrackNumber = &song.Track
	}
	if song.DiscNumber > 0 {
		track.DiscNumber = &song.DiscNumber
	}
	track.Year = optionalYear(song.Year)
	return track
}

func toAPIArtist(artist navidrome.Artist) genapi.Artist {
	return genapi.Artist{
		Id:   toAPIOpaqueID(navidrome.KindArtist, artist.ID),
		Name: artist.Name,
	}
}

func toAPIAlbum(album navidrome.Album) genapi.Album {
	entry := genapi.Album{
		Id:     toAPIOpaqueID(navidrome.KindAlbum, album.ID),
		Name:   album.Name,
		Artist: album.Artist,
	}
	entry.ArtistId = optionalArtistID(album.ArtistID)
	entry.Year = optionalYear(album.Year)
	return entry
}

func toAPIOpaqueID(kind, raw string) genapi.OpaqueId {
	return genapi.OpaqueId(navidrome.EncodeOpaqueID(kind, raw))
}

func optionalArtistID(raw string) *genapi.OpaqueId {
	if raw == "" {
		return nil
	}
	encoded := genapi.OpaqueId(navidrome.EncodeOpaqueID(navidrome.KindArtist, raw))
	return &encoded
}

func optionalAlbumID(raw string) *genapi.OpaqueId {
	if raw == "" {
		return nil
	}
	encoded := genapi.OpaqueId(navidrome.EncodeOpaqueID(navidrome.KindAlbum, raw))
	return &encoded
}

func optionalYear(year int) *int {
	if year <= 0 {
		return nil
	}
	return &year
}

// contextWithUpstreamRequest attaches the pre-validated upstream request for
// the proxy rewrite step.
func contextWithUpstreamRequest(ctx context.Context, req *http.Request) context.Context {
	return context.WithValue(ctx, upstreamRequestKey{}, req)
}
