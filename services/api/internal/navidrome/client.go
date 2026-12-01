package navidrome

import (
	"context"
	"crypto/md5" //nolint:gosec // Subsonic token authentication is defined as md5(password+salt) by the API.
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	subsonicAPIVersion = "1.16.1"

	// Subsonic error code for "wrong username or password", the only upstream
	// failure that maps to a rejected credential instead of an engine fault.
	subsonicCodeWrongCredentials = 40
	// Subsonic error code for missing data, e.g. an unknown stream identifier.
	subsonicCodeDataNotFound = 70

	// credentialCheckTimeout bounds the whole credential verification,
	// including the engine round trip, so login never hangs on a stalled
	// upstream.
	credentialCheckTimeout = 10 * time.Second

	// metadataTimeout bounds every catalog metadata round trip. Media streams
	// are not bounded here; they live for the whole playback.
	metadataTimeout = 10 * time.Second

	// Album list sorts Tanzin accepts, mapped to the engine's getAlbumList2
	// type values.
	albumSortAlphabetical = "alphabeticalByName"
	albumSortNewest       = "newest"
)

var (
	// ErrUpstream means the music engine could not answer a request in a way
	// Tanzin can interpret. Details stay out of public responses.
	ErrUpstream = errors.New("navidrome: upstream request failed")

	// ErrCredentialRejected means Navidrome answered a well-formed credential
	// check with an authentication failure.
	ErrCredentialRejected = errors.New("navidrome: credential rejected")

	// ErrDataNotFound means the engine answered a request for a specific
	// resource that does not exist.
	ErrDataNotFound = errors.New("navidrome: data not found")

	// ErrTooManyTranscodes maps the engine's concurrency guard, which arrives
	// as an HTTP 429 with a Retry-After header.
	ErrTooManyTranscodes = errors.New("navidrome: too many concurrent transcodes")
)

// SubsonicError carries the engine's error code for precise mapping.
type SubsonicError struct {
	Code int
	// HTTPStatus is set when the engine answered with a real HTTP failure
	// status, e.g. 429 for exhausted transcode capacity.
	HTTPStatus int
	RetryAfter string
}

func (e *SubsonicError) Error() string {
	return fmt.Sprintf("navidrome: subsonic error code=%d", e.Code)
}

// Client talks to the private Navidrome instance.
//
// Identity handling follows Navidrome's externalized authentication contract:
// requests that already carry Tanzin's validated identity are authenticated
// with the trusted user header from the API's own address, and credential
// checks use transient Subsonic token authentication. Passwords never persist
// anywhere in Tanzin; they live only inside a single credential check call.
// Transport failures are sanitized before they become errors: raw transport
// errors embed the full request URL, which for credential checks carries the
// Subsonic token and salt in the query string.
type Client struct {
	baseURL    *url.URL
	userHeader string
	clientName string
	transport  *http.Transport
	http       *http.Client
}

// TransportWrapper decorates the shared upstream transport. The deployment
// wiring uses it to attach OpenTelemetry propagation without the engine
// adapter depending on the telemetry SDK.
type TransportWrapper func(http.RoundTripper) http.RoundTripper

func NewClient(baseURL, userHeader, clientName string, wrappers ...TransportWrapper) (*Client, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return nil, fmt.Errorf("navidrome base url: %w", err)
	}
	if parsed.Scheme == "" || parsed.Host == "" {
		return nil, fmt.Errorf("navidrome base url %q is not absolute", baseURL)
	}
	// Bounded connection and response-header waits, unrestricted response
	// body lifetime: stream responses live for the whole playback while
	// metadata calls bound themselves through request contexts.
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ResponseHeaderTimeout: 15 * time.Second,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   16,
	}
	var roundTripper http.RoundTripper = transport
	for _, wrap := range wrappers {
		if wrap != nil {
			roundTripper = wrap(roundTripper)
		}
	}
	return &Client{
		baseURL:    parsed,
		userHeader: userHeader,
		clientName: clientName,
		transport:  transport,
		http:       &http.Client{Transport: roundTripper},
	}, nil
}

// Transport returns the private transport shared with the media proxy so
// both paths apply identical connection budgets.
func (c *Client) Transport() *http.Transport { return c.transport }

// RoundTripTransport returns the fully wrapped transport, including any
// telemetry decoration, for callers that execute upstream requests directly.
func (c *Client) RoundTripTransport() http.RoundTripper { return c.http.Transport }

// sanitizeTransportError maps a transport failure to a category without
// retaining the request URL, its query string or any credential material.
func sanitizeTransportError(err error) error {
	switch {
	case err == nil:
		return fmt.Errorf("%w: unknown transport failure", ErrUpstream)
	case errors.Is(err, context.Canceled):
		return fmt.Errorf("%w: request canceled", ErrUpstream)
	case errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("%w: deadline exceeded", ErrUpstream)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Errorf("%w: connection refused", ErrUpstream)
	case errors.Is(err, syscall.ECONNRESET):
		return fmt.Errorf("%w: connection reset", ErrUpstream)
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return fmt.Errorf("%w: timeout", ErrUpstream)
	}
	return fmt.Errorf("%w: connection failure", ErrUpstream)
}

type subsonicEnvelope struct {
	SubsonicResponse subsonicResponse `json:"subsonic-response"`
}

type subsonicResponse struct {
	Status  string         `json:"status"`
	Version string         `json:"version,omitempty"`
	Error   *subsonicError `json:"error,omitempty"`
}

type subsonicError struct {
	Code int `json:"code"`
}

// do issues a Subsonic request. When username is non-empty the request is
// authenticated through the trusted user header and credential parameters are
// omitted; otherwise credential parameters must already be present in query.
func (c *Client) do(ctx context.Context, endpoint string, query url.Values, username string) (*subsonicResponse, error) {
	req, err := c.newRequest(ctx, endpoint, query, username)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		// Never surface transport error text: it embeds the full request URL
		// including credential query parameters.
		return nil, sanitizeTransportError(err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: unexpected HTTP status %d", ErrUpstream, resp.StatusCode)
	}

	var envelope subsonicEnvelope
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&envelope); err != nil {
		return nil, fmt.Errorf("%w: undecodable response body: %v", ErrUpstream, err)
	}
	sr := &envelope.SubsonicResponse
	if sr.Status == "ok" {
		return sr, nil
	}
	code := 0
	if sr.Error != nil {
		code = sr.Error.Code
	}
	return nil, &SubsonicError{Code: code}
}

// newRequest builds a Subsonic GET request. When username is empty the
// identity header is explicitly removed: a credential check must never carry
// an identity header, because Navidrome would trust it instead of verifying
// the supplied credentials.
func (c *Client) newRequest(ctx context.Context, endpoint string, query url.Values, username string) (*http.Request, error) {
	u := *c.baseURL
	u.Path = c.baseURL.Path + "/rest/" + endpoint

	q := url.Values{}
	q.Set("v", subsonicAPIVersion)
	q.Set("c", c.clientName)
	q.Set("f", "json")
	for key, values := range query {
		q[key] = values
	}
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", c.clientName)
	if username != "" {
		req.Header.Set(c.userHeader, username)
	} else {
		req.Header.Del(c.userHeader)
	}
	return req, nil
}

// CheckCredentials verifies a username and password pair through a private
// Subsonic ping using token authentication, so the password itself never
// crosses the network. Navidrome answers wrong credentials with HTTP 200 and
// a failed body; both that pattern and plain HTTP failures are treated as
// rejections or engine faults as appropriate. The check runs under a bounded
// context so a stalled engine cannot extend login indefinitely.
func (c *Client) CheckCredentials(ctx context.Context, username, password string) (bool, error) {
	checkCtx, cancel := context.WithTimeout(ctx, credentialCheckTimeout)
	defer cancel()

	salt := make([]byte, 8)
	if _, err := rand.Read(salt); err != nil {
		return false, fmt.Errorf("navidrome: salt generation: %w", err)
	}
	saltHex := hex.EncodeToString(salt)
	digest := md5.Sum([]byte(password + saltHex)) //nolint:gosec // Subsonic token scheme.

	query := url.Values{}
	query.Set("u", username)
	query.Set("t", hex.EncodeToString(digest[:]))
	query.Set("s", saltHex)

	_, err := c.do(checkCtx, "ping", query, "")
	if err == nil {
		return true, nil
	}
	var subErr *SubsonicError
	if errors.As(err, &subErr) && subErr.Code == subsonicCodeWrongCredentials {
		return false, nil
	}
	return false, err
}

// Song is a search result entry. Format and BitRateKbps carry the engine's
// source facts for the delivery decision; both are empty when the engine
// does not report them.
type Song struct {
	ID          string
	Title       string
	Artist      string
	ArtistID    string
	Album       string
	AlbumID     string
	Track       int
	DiscNumber  int
	Year        int
	DurationMs  int
	Format      string
	BitRateKbps int
}

// Artist is a search result entry.
type Artist struct {
	ID   string
	Name string
}

// Album is a search result entry.
type Album struct {
	ID       string
	Name     string
	Artist   string
	ArtistID string
	Year     int
}

type searchResult3 struct {
	Song   []searchSong   `json:"song"`
	Artist []searchArtist `json:"artist"`
	Album  []searchAlbum  `json:"album"`
}

type searchSong struct {
	ID         string  `json:"id"`
	Title      string  `json:"title"`
	Artist     string  `json:"artist"`
	ArtistID   string  `json:"artistId"`
	Album      string  `json:"album"`
	AlbumID    string  `json:"albumId"`
	Track      int     `json:"track"`
	DiscNumber int     `json:"discNumber"`
	Year       int     `json:"year"`
	Duration   float64 `json:"duration"`
	Suffix     string  `json:"suffix"`
	BitRate    int     `json:"bitRate"`
}

type searchArtist struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type searchAlbum struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Artist   string `json:"artist"`
	ArtistID string `json:"artistId"`
	Year     int    `json:"year"`
}

// fetchInto issues a metadata request as the mapped user and decodes the
// named payload section of the successful response into out. The engine
// reports failures inside a 200 body, so the status check precedes decoding.
func (c *Client) fetchInto(ctx context.Context, endpoint string, query url.Values, username, payloadKey string, out any) error {
	reqCtx, cancel := context.WithTimeout(ctx, metadataTimeout)
	defer cancel()

	req, err := c.newRequest(reqCtx, endpoint, query, username)
	if err != nil {
		return err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return sanitizeTransportError(err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: unexpected HTTP status %d", ErrUpstream, resp.StatusCode)
	}

	// The payload key varies per endpoint, so the response is decoded as raw
	// maps first and the named section is decoded into the caller's type.
	var top struct {
		SubsonicResponse map[string]json.RawMessage `json:"subsonic-response"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&top); err != nil {
		return fmt.Errorf("%w: undecodable response body: %v", ErrUpstream, err)
	}
	inner := top.SubsonicResponse
	if inner == nil {
		return fmt.Errorf("%w: response envelope missing", ErrUpstream)
	}
	if string(inner["status"]) != `"ok"` {
		code := 0
		var subErr struct {
			Code int `json:"code"`
		}
		if raw, ok := inner["error"]; ok {
			_ = json.Unmarshal(raw, &subErr)
			code = subErr.Code
		}
		return &SubsonicError{Code: code}
	}
	raw, ok := inner[payloadKey]
	if !ok {
		return fmt.Errorf("%w: response payload %q missing", ErrUpstream, payloadKey)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%w: undecodable %s payload: %v", ErrUpstream, payloadKey, err)
	}
	return nil
}

// Search runs a bounded search3 query as the mapped user. Results keep the
// engine's relevance order truncated to the requested counts.
func (c *Client) Search(ctx context.Context, username, query string, songCount, artistCount, albumCount int) ([]Song, []Artist, []Album, error) {
	params := url.Values{}
	params.Set("query", query)
	params.Set("songCount", strconv.Itoa(songCount))
	params.Set("songOffset", "0")
	params.Set("artistCount", strconv.Itoa(artistCount))
	params.Set("artistOffset", "0")
	params.Set("albumCount", strconv.Itoa(albumCount))
	params.Set("albumOffset", "0")

	var result searchResult3
	if err := c.fetchInto(ctx, "search3", params, username, "searchResult3", &result); err != nil {
		return nil, nil, nil, err
	}
	songs := make([]Song, 0, len(result.Song))
	for _, song := range result.Song {
		songs = append(songs, Song{
			ID:          song.ID,
			Title:       song.Title,
			Artist:      song.Artist,
			ArtistID:    song.ArtistID,
			Album:       song.Album,
			AlbumID:     song.AlbumID,
			Track:       song.Track,
			DiscNumber:  song.DiscNumber,
			Year:        song.Year,
			DurationMs:  int(song.Duration*1000 + 0.5),
			Format:      song.Suffix,
			BitRateKbps: song.BitRate,
		})
	}
	artists := make([]Artist, 0, len(result.Artist))
	for _, artist := range result.Artist {
		artists = append(artists, Artist{ID: artist.ID, Name: artist.Name})
	}
	albums := make([]Album, 0, len(result.Album))
	for _, album := range result.Album {
		albums = append(albums, Album{
			ID:       album.ID,
			Name:     album.Name,
			Artist:   album.Artist,
			ArtistID: album.ArtistID,
			Year:     album.Year,
		})
	}
	return songs, artists, albums, nil
}

// CatalogArtist extends the search-result artist entry with detail fields.
// CatalogAlbum extends the search-result album entry with count fields the
// engine exposes on browse responses.
type (
	CatalogArtist struct {
		Artist
		AlbumCount int
	}
	CatalogAlbum struct {
		Album
		SongCount  int
		DurationMs int
	}
)

type artistsEnvelope struct {
	Index []struct {
		Name   string          `json:"name"`
		Artist []catalogArtist `json:"artist"`
	} `json:"index"`
}

type catalogArtist struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	AlbumCount int    `json:"albumCount"`
}

type albumListEnvelope struct {
	Album []catalogAlbum `json:"album"`
}

type catalogAlbum struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Artist    string  `json:"artist"`
	ArtistID  string  `json:"artistId"`
	Year      int     `json:"year"`
	SongCount int     `json:"songCount"`
	Duration  float64 `json:"duration"`
}

type artistEnvelope struct {
	ID         string         `json:"id"`
	Name       string         `json:"name"`
	AlbumCount int            `json:"albumCount"`
	Album      []catalogAlbum `json:"album"`
}

type albumEnvelope struct {
	ID       string       `json:"id"`
	Name     string       `json:"name"`
	Artist   string       `json:"artist"`
	ArtistID string       `json:"artistId"`
	Year     int          `json:"year"`
	Song     []searchSong `json:"song"`
}

type songEnvelope struct {
	searchSong
}

// Artists returns a bounded page from the engine's alphabetical index.
func (c *Client) Artists(ctx context.Context, username string, limit, offset int) ([]CatalogArtist, error) {
	var envelope artistsEnvelope
	if err := c.fetchInto(ctx, "getArtists", url.Values{}, username, "artists", &envelope); err != nil {
		return nil, err
	}
	page := make([]CatalogArtist, 0, limit)
	for _, section := range envelope.Index {
		for _, entry := range section.Artist {
			if offset > 0 {
				offset--
				continue
			}
			page = append(page, CatalogArtist{
				Artist:     Artist{ID: entry.ID, Name: entry.Name},
				AlbumCount: entry.AlbumCount,
			})
			if len(page) == limit {
				return page, nil
			}
		}
	}
	return page, nil
}

// ArtistDetail returns one artist and its albums in the engine's ordering.
func (c *Client) ArtistDetail(ctx context.Context, username, artistID string) (CatalogArtist, []CatalogAlbum, error) {
	var envelope artistEnvelope
	params := url.Values{}
	params.Set("id", artistID)
	if err := c.fetchInto(ctx, "getArtist", params, username, "artist", &envelope); err != nil {
		return CatalogArtist{}, nil, err
	}
	albums := make([]CatalogAlbum, 0, len(envelope.Album))
	for _, album := range envelope.Album {
		albums = append(albums, catalogAlbumToAlbum(album))
	}
	detail := CatalogArtist{
		Artist:     Artist{ID: envelope.ID, Name: envelope.Name},
		AlbumCount: envelope.AlbumCount,
	}
	return detail, albums, nil
}

// Albums lists catalog albums in the requested sort, truncated to limit,
// starting at offset. The engine supports bounded offset paging natively.
func (c *Client) Albums(ctx context.Context, username string, sort string, limit, offset int) ([]CatalogAlbum, error) {
	engineSort := albumSortAlphabetical
	if sort == "newest" {
		engineSort = albumSortNewest
	}
	params := url.Values{}
	params.Set("type", engineSort)
	// The engine accepts up to 500 entries per list request.
	if limit > 500 {
		limit = 500
	}
	params.Set("size", strconv.Itoa(limit))
	params.Set("offset", strconv.Itoa(offset))

	var envelope albumListEnvelope
	if err := c.fetchInto(ctx, "getAlbumList2", params, username, "albumList2", &envelope); err != nil {
		return nil, err
	}
	albums := make([]CatalogAlbum, 0, len(envelope.Album))
	for _, album := range envelope.Album {
		albums = append(albums, catalogAlbumToAlbum(album))
	}
	return albums, nil
}

// AlbumDetail returns one album and its songs in disc and track order.
func (c *Client) AlbumDetail(ctx context.Context, username, albumID string) (CatalogAlbum, []Song, error) {
	var envelope albumEnvelope
	params := url.Values{}
	params.Set("id", albumID)
	if err := c.fetchInto(ctx, "getAlbum", params, username, "album", &envelope); err != nil {
		return CatalogAlbum{}, nil, err
	}
	album := catalogAlbumToAlbum(catalogAlbum{
		ID:       envelope.ID,
		Name:     envelope.Name,
		Artist:   envelope.Artist,
		ArtistID: envelope.ArtistID,
		Year:     envelope.Year,
	})
	songs := make([]Song, 0, len(envelope.Song))
	for _, child := range envelope.Song {
		songs = append(songs, songFromChild(child))
	}
	return album, songs, nil
}

// TrackDetail returns one track by identifier.
func (c *Client) TrackDetail(ctx context.Context, username, trackID string) (Song, error) {
	var envelope songEnvelope
	params := url.Values{}
	params.Set("id", trackID)
	if err := c.fetchInto(ctx, "getSong", params, username, "song", &envelope); err != nil {
		return Song{}, err
	}
	return songFromChild(envelope.searchSong), nil
}

// Lyrics is the sanitized lyric content of one track. When Synced is true
// every line carries a valid start offset and lines are ordered by it.
type Lyrics struct {
	Synced bool
	Lines  []LyricsLine
}

type LyricsLine struct {
	StartMs int
	Text    string
}

// Lyric bounds keep the public response predictable on malformed or hostile
// engine content. Text is relayed as plain text and must be rendered as text.
const (
	lyricMaxLines      = 500
	lyricMaxLineLength = 2000
)

type lyricsListEnvelope struct {
	StructuredLyrics []structuredLyrics `json:"structuredLyrics"`
}

type structuredLyrics struct {
	Synced bool           `json:"synced"`
	Offset int            `json:"offset"`
	Lang   string         `json:"lang"`
	Line   []lyricsOnLine `json:"line"`
}

type lyricsOnLine struct {
	Start *int   `json:"start"`
	Value string `json:"value"`
}

// Lyrics returns the lyric content the engine holds for a validated track.
// The engine answers missing lyrics with an empty list rather than an error.
func (c *Client) Lyrics(ctx context.Context, username, trackID string) (Lyrics, error) {
	var envelope lyricsListEnvelope
	params := url.Values{}
	params.Set("id", trackID)
	if err := c.fetchInto(ctx, "getLyricsBySongId", params, username, "lyricsList", &envelope); err != nil {
		return Lyrics{}, err
	}
	return buildLyrics(envelope), nil
}

// buildLyrics picks the best lyric entry and normalizes it. The engine
// returns structured lyrics unsanitized: malformed timestamps surface as
// out-of-order or absurd offsets, and lines may miss their start value. The
// normalized form keeps every non-empty line, serves an entry with any
// missing start as unsynced, clamps negative offsets and orders synced lines
// by start.
func buildLyrics(envelope lyricsListEnvelope) Lyrics {
	best := -1
	for index, entry := range envelope.StructuredLyrics {
		if entry.Synced {
			best = index
			break
		}
		if best == -1 {
			best = index
		}
	}
	if best == -1 {
		return Lyrics{Synced: false, Lines: []LyricsLine{}}
	}
	entry := envelope.StructuredLyrics[best]

	lines := make([]LyricsLine, 0, len(entry.Line))
	synced := entry.Synced
	for _, raw := range entry.Line {
		text := strings.TrimSpace(raw.Value)
		if text == "" {
			continue
		}
		if len(text) > lyricMaxLineLength {
			text = text[:lyricMaxLineLength]
		}
		if raw.Start == nil {
			// One unstampable line breaks the sync invariant for the whole
			// entry: serving it unsynced keeps the content usable.
			synced = false
			lines = append(lines, LyricsLine{Text: text})
			continue
		}
		start := *raw.Start + entry.Offset
		if start < 0 {
			start = 0
		}
		lines = append(lines, LyricsLine{StartMs: start, Text: text})
	}
	if len(lines) > lyricMaxLines {
		lines = lines[:lyricMaxLines]
	}
	if synced && len(lines) > 0 {
		sort.SliceStable(lines, func(i, j int) bool { return lines[i].StartMs < lines[j].StartMs })
	} else {
		synced = false
		for index := range lines {
			lines[index].StartMs = 0
		}
	}
	return Lyrics{Synced: synced, Lines: lines}
}

func catalogAlbumToAlbum(entry catalogAlbum) CatalogAlbum {
	return CatalogAlbum{
		Album: Album{
			ID:       entry.ID,
			Name:     entry.Name,
			Artist:   entry.Artist,
			ArtistID: entry.ArtistID,
			Year:     entry.Year,
		},
		SongCount:  entry.SongCount,
		DurationMs: int(entry.Duration*1000 + 0.5),
	}
}

func songFromChild(child searchSong) Song {
	return Song{
		ID:          child.ID,
		Title:       child.Title,
		Artist:      child.Artist,
		ArtistID:    child.ArtistID,
		Album:       child.Album,
		AlbumID:     child.AlbumID,
		Track:       child.Track,
		DiscNumber:  child.DiscNumber,
		Year:        child.Year,
		DurationMs:  int(child.Duration*1000 + 0.5),
		Format:      child.Suffix,
		BitRateKbps: child.BitRate,
	}
}

// NewCoverArtRequest builds the upstream artwork request for a validated
// artist or album as the mapped user. The media proxy owns header stripping
// and response handling.
func (c *Client) NewCoverArtRequest(ctx context.Context, username, rawID string, size int) (*http.Request, error) {
	query := url.Values{}
	query.Set("id", rawID)
	if size > 0 {
		query.Set("size", strconv.Itoa(size))
	}
	return c.newRequest(ctx, "getCoverArt", query, username)
}

// NewStreamRequest builds the upstream media request for a validated track as
// the mapped user. The media proxy owns header stripping and response
// handling; this function only constructs the request with the trusted
// identity header.
func (c *Client) NewStreamRequest(ctx context.Context, username, trackID string) (*http.Request, error) {
	query := url.Values{}
	// Error responses are requested as JSON so the media handler can detect
	// the Subsonic failure-in-a-200-body pattern. format=raw pins Original
	// delivery explicitly, so per-player transcoding profiles can never
	// silently re-encode a stream Tanzin intends to pass through untouched.
	query.Set("id", trackID)
	query.Set("format", "raw")
	return c.newRequest(ctx, "stream", query, username)
}

// NewConvertedStreamRequest builds the upstream request for an on-demand
// conversion of a validated track. Both the output codec and the bitrate
// ceiling are computed from validated inputs inside Tanzin; a client can
// never override them, only the quality mode it is authorized to request.
func (c *Client) NewConvertedStreamRequest(ctx context.Context, username, trackID, format string, maxBitRate int) (*http.Request, error) {
	query := url.Values{}
	query.Set("id", trackID)
	query.Set("format", format)
	query.Set("maxBitRate", strconv.Itoa(maxBitRate))
	return c.newRequest(ctx, "stream", query, username)
}

// DoStream executes a pre-built media stream request on the shared private
// transport. Unlike metadata calls the response body belongs entirely to the
// caller and the error comes back unsanitized, because the conversion path
// must distinguish client cancellation from engine faults. Stream request
// URLs carry no credential material, so a sanitized log category is still
// available through TransportErrorCategory.
func (c *Client) DoStream(req *http.Request) (*http.Response, error) {
	return c.http.Do(req)
}

// TransportErrorCategory maps a stream transport failure to a safe category
// for logs, dropping the request URL and any error detail text.
func TransportErrorCategory(err error) error {
	return sanitizeTransportError(err)
}

// PingHealth checks the engine's plain health endpoint. It reports service
// reachability only and performs no authentication.
func (c *Client) PingHealth(ctx context.Context) error {
	healthCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	u := *c.baseURL
	u.Path = c.baseURL.Path + "/ping"
	req, err := http.NewRequestWithContext(healthCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return err
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return sanitizeTransportError(err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: health endpoint HTTP status %d", ErrUpstream, resp.StatusCode)
	}
	return nil
}

// ParseSubsonicError returns the engine error behind err, or nil.
func ParseSubsonicError(err error) *SubsonicError {
	var subErr *SubsonicError
	if errors.As(err, &subErr) {
		return subErr
	}
	return nil
}
