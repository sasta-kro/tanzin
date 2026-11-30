package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
)

const (
	maxLoginBodyBytes = 8 << 10
	searchQueryMax    = 100
	searchLimitMax    = 50
	searchLimitDef    = 20
)

// authFailed is the single authentication failure emitted for invalid
// credentials, unknown accounts and unapproved accounts alike.
func (h *Handler) authFailed(w http.ResponseWriter, r *http.Request) {
	problem.Write(w, r, http.StatusUnauthorized, "Invalid credentials or unapproved account.")
}

// requireSession resolves the session cookie to the mapped identity. Any
// missing, expired, revoked or disabled-account session fails the same way.
func (h *Handler) requireSession(w http.ResponseWriter, r *http.Request) (auth.Session, bool) {
	cookie, err := r.Cookie(h.cfg.CookieName)
	if err != nil || cookie.Value == "" {
		h.authFailed(w, r)
		return auth.Session{}, false
	}
	session, err := h.store.Resolve(r.Context(), cookie.Value)
	if err != nil {
		if errors.Is(err, auth.ErrNoSession) {
			h.authFailed(w, r)
			return auth.Session{}, false
		}
		h.logger.ErrorContext(r.Context(), "session lookup failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Session lookup failed.")
		return auth.Session{}, false
	}
	return session, true
}

// requireSameOrigin enforces the configured origin on login and on
// cookie-authenticated mutations. CSRF protection does not rely on CORS.
// Same-origin browser sessions and fixture HTTP clients send Origin
// deliberately; requests without it fail closed.
func (h *Handler) requireSameOrigin(w http.ResponseWriter, r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		problem.Write(w, r, http.StatusForbidden, "Origin header is required.")
		return false
	}
	for _, allowed := range h.cfg.AllowedOrigins {
		if strings.EqualFold(origin, allowed) {
			return true
		}
	}
	problem.Write(w, r, http.StatusForbidden, "Origin is not allowed.")
	return false
}

// Login implements POST /api/v1/auth/login. It validates the configured
// origin and JSON media type before touching credentials, so CSRF and
// non-JSON requests fail closed without a session being issued.
func (h *Handler) Login(w http.ResponseWriter, r *http.Request) {
	clientAddr := httpx.ClientAddrFromContext(r.Context())
	if allowed, retryAfter := h.limiter.Allow(clientAddr); !allowed {
		w.Header().Set("Retry-After", formatSeconds(retryAfter))
		problem.Write(w, r, http.StatusTooManyRequests, "Too many login attempts. Try again later.")
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	if !isJSONContentType(r.Header.Get("Content-Type")) {
		problem.Write(w, r, http.StatusUnsupportedMediaType, "Content-Type must be application/json.")
		return
	}

	var body genapi.LoginJSONRequestBody
	r.Body = http.MaxBytesReader(w, r.Body, maxLoginBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		problem.Write(w, r, http.StatusBadRequest, "Invalid request body.")
		return
	}
	// Length bounds are measured in Unicode characters, matching the OpenAPI
	// maxLength semantics and account creation.
	if runes := utf8.RuneCountInString(body.Username); runes < 1 || runes > 64 {
		problem.Write(w, r, http.StatusBadRequest, "Invalid username length.")
		return
	}
	if runes := utf8.RuneCountInString(body.Password); runes < 1 || runes > 128 {
		problem.Write(w, r, http.StatusBadRequest, "Invalid password length.")
		return
	}

	// Unknown accounts and unapproved accounts receive the same failure as
	// wrong credentials and skip the engine check entirely. The lookup folds
	// case like the engine's username matching; the stored binding keeps its
	// bound spelling and is what the credential check presents.
	user, err := h.store.GetUserByNavidromeUsername(r.Context(), body.Username)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			h.authFailed(w, r)
			return
		}
		h.logger.ErrorContext(r.Context(), "user lookup failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Login failed.")
		return
	}
	if user.Status != "active" {
		h.authFailed(w, r)
		return
	}

	ok, err := h.checker.CheckCredentials(r.Context(), user.NavidromeUsername, body.Password)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "credential check failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Authentication service is unavailable.")
		return
	}
	if !ok {
		h.authFailed(w, r)
		return
	}

	// Session creation re-checks the account state observed above, so a
	// credential check that raced a disablement, reenablement or credential
	// rotation is rejected instead of issuing a session against stale state.
	token, err := h.store.CreateSessionForState(r.Context(), user.ID, user.CredentialEpoch)
	if err != nil {
		if errors.Is(err, auth.ErrStaleAccountState) {
			h.authFailed(w, r)
			return
		}
		h.logger.ErrorContext(r.Context(), "session creation failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Login failed.")
		return
	}
	// Expired sessions older than the sweep grace are dropped opportunistically.
	h.store.Sweep(r.Context())

	auth.SetSessionCookie(w, h.cfg.CookieName, token, h.store.TTL(), h.cfg.CookieSecure)
	writeJSON(w, http.StatusOK, genapi.LoginResponse{User: toAPIUser(user.ID, user.NavidromeUsername, user.DisplayName, user.Role)})
}

// Logout implements POST /api/v1/auth/logout. It revokes the session
// server-side so replaying the old cookie fails.
func (h *Handler) Logout(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if err := h.store.Revoke(r.Context(), session.SessionID); err != nil {
		h.logger.ErrorContext(r.Context(), "session revocation failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Logout failed.")
		return
	}
	auth.ClearSessionCookie(w, h.cfg.CookieName, h.cfg.CookieSecure)
	w.WriteHeader(http.StatusNoContent)
}

// GetMe implements GET /api/v1/me.
func (h *Handler) GetMe(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, genapi.User{
		Id:          session.UserID,
		Username:    session.Username,
		DisplayName: session.DisplayName,
		Role:        genapi.UserRole(session.Role),
	})
}

// Search implements GET /api/v1/search. The generated binding enforces the
// presence of q; the length and limit bounds are enforced here.
func (h *Handler) Search(w http.ResponseWriter, r *http.Request, params genapi.SearchParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}

	rawQuery := strings.TrimSpace(params.Q)
	// The 100-character bound is measured in Unicode characters, matching the
	// OpenAPI maxLength semantics.
	if runes := utf8.RuneCountInString(rawQuery); runes < 1 || runes > searchQueryMax {
		problem.Write(w, r, http.StatusBadRequest, "Search text must be 1 to 100 characters.")
		return
	}
	limit := searchLimitDef
	if params.Limit != nil {
		if *params.Limit < 1 {
			problem.Write(w, r, http.StatusBadRequest, "Limit must be a positive integer.")
			return
		}
		limit = *params.Limit
	}
	if limit > searchLimitMax {
		limit = searchLimitMax
	}

	songs, artists, albums, err := h.nav.Search(r.Context(), session.Username, rawQuery, limit, limit, limit)
	if err != nil {
		h.logger.WarnContext(r.Context(), "search failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return
	}

	tracks := make([]genapi.Track, 0, len(songs))
	for _, song := range songs {
		track := genapi.Track{
			Id:         navidrome.EncodeOpaqueID(navidrome.KindTrack, song.ID),
			Title:      song.Title,
			Artist:     song.Artist,
			Album:      song.Album,
			DurationMs: song.DurationMs,
		}
		if song.ArtistID != "" {
			encoded := navidrome.EncodeOpaqueID(navidrome.KindArtist, song.ArtistID)
			track.ArtistId = &encoded
		}
		if song.AlbumID != "" {
			encoded := navidrome.EncodeOpaqueID(navidrome.KindAlbum, song.AlbumID)
			track.AlbumId = &encoded
		}
		if song.Track > 0 {
			track.TrackNumber = &song.Track
		}
		if song.DiscNumber > 0 {
			track.DiscNumber = &song.DiscNumber
		}
		if song.Year > 0 {
			track.Year = &song.Year
		}
		tracks = append(tracks, track)
	}

	apiArtists := make([]genapi.Artist, 0, len(artists))
	for _, artist := range artists {
		apiArtists = append(apiArtists, genapi.Artist{
			Id:   navidrome.EncodeOpaqueID(navidrome.KindArtist, artist.ID),
			Name: artist.Name,
		})
	}

	apiAlbums := make([]genapi.Album, 0, len(albums))
	for _, album := range albums {
		entry := genapi.Album{
			Id:     navidrome.EncodeOpaqueID(navidrome.KindAlbum, album.ID),
			Name:   album.Name,
			Artist: album.Artist,
		}
		if album.ArtistID != "" {
			encoded := navidrome.EncodeOpaqueID(navidrome.KindArtist, album.ArtistID)
			entry.ArtistId = &encoded
		}
		if album.Year > 0 {
			entry.Year = &album.Year
		}
		apiAlbums = append(apiAlbums, entry)
	}

	writeJSON(w, http.StatusOK, genapi.SearchResponse{
		Query:   rawQuery,
		Limit:   limit,
		Tracks:  tracks,
		Artists: apiArtists,
		Albums:  apiAlbums,
	})
}

func toAPIUser(id, username, displayName, role string) genapi.User {
	return genapi.User{
		Id:          id,
		Username:    username,
		DisplayName: displayName,
		Role:        genapi.UserRole(role),
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// isJSONContentType reports whether the request declares a JSON body. It
// parses parameters (charset and such) instead of string matching.
func isJSONContentType(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	return err == nil && mediaType == "application/json"
}

func formatSeconds(d time.Duration) string {
	seconds := int(d.Seconds())
	if seconds < 1 {
		seconds = 1
	}
	return strconv.Itoa(seconds)
}
