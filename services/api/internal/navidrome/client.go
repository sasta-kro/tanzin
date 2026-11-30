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

	// maxUpstreamMessageLen bounds upstream error text kept in internal error
	// values, so unbounded or hostile upstream strings never grow logs.
	maxUpstreamMessageLen = 200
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
	Code    int
	Message string
	// HTTPStatus is set when the engine answered with a real HTTP failure
	// status, e.g. 429 for exhausted transcode capacity.
	HTTPStatus int
	RetryAfter string
}

func (e *SubsonicError) Error() string {
	return fmt.Sprintf("navidrome: subsonic error code=%d message=%q", e.Code, e.Message)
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

func NewClient(baseURL, userHeader, clientName string) (*Client, error) {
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
	return &Client{
		baseURL:    parsed,
		userHeader: userHeader,
		clientName: clientName,
		transport:  transport,
		http:       &http.Client{Transport: transport},
	}, nil
}

// Transport returns the private transport shared with the media proxy so
// both paths apply identical connection budgets.
func (c *Client) Transport() *http.Transport { return c.transport }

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

// sanitizeUpstreamMessage bounds upstream error text: it strips control
// characters, guarantees valid UTF-8 and caps the length. Upstream messages
// are never forwarded to public responses.
func sanitizeUpstreamMessage(message string) string {
	message = strings.ToValidUTF8(message, "�")
	message = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, message)
	runes := []rune(message)
	if len(runes) > maxUpstreamMessageLen {
		runes = runes[:maxUpstreamMessageLen]
	}
	return string(runes)
}

func newSubsonicError(code int, message string) *SubsonicError {
	return &SubsonicError{Code: code, Message: sanitizeUpstreamMessage(message)}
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
	Code    int    `json:"code"`
	Message string `json:"message"`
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
	message := ""
	if sr.Error != nil {
		code = sr.Error.Code
		message = sr.Error.Message
	}
	return nil, newSubsonicError(code, message)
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

// Song is a search result entry.
type Song struct {
	ID         string
	Title      string
	Artist     string
	ArtistID   string
	Album      string
	AlbumID    string
	Track      int
	DiscNumber int
	Year       int
	DurationMs int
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

type searchEnvelope struct {
	SubsonicResponse struct {
		Status        string         `json:"status"`
		SearchResult3 searchResult3  `json:"searchResult3"`
		Error         *subsonicError `json:"error,omitempty"`
	} `json:"subsonic-response"`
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

// Search runs a bounded search3 query as the mapped user. Results keep the
// engine's relevance order truncated to the requested counts.
func (c *Client) Search(ctx context.Context, username, query string, songCount, artistCount, albumCount int) ([]Song, []Artist, []Album, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	params := url.Values{}
	params.Set("query", query)
	params.Set("songCount", strconv.Itoa(songCount))
	params.Set("songOffset", "0")
	params.Set("artistCount", strconv.Itoa(artistCount))
	params.Set("artistOffset", "0")
	params.Set("albumCount", strconv.Itoa(albumCount))
	params.Set("albumOffset", "0")

	req, err := c.newRequest(reqCtx, "search3", params, username)
	if err != nil {
		return nil, nil, nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, nil, nil, sanitizeTransportError(err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		return nil, nil, nil, fmt.Errorf("%w: unexpected HTTP status %d", ErrUpstream, resp.StatusCode)
	}

	var envelope searchEnvelope
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&envelope); err != nil {
		return nil, nil, nil, fmt.Errorf("%w: undecodable response body: %v", ErrUpstream, err)
	}
	sr := &envelope.SubsonicResponse
	if sr.Status != "ok" {
		code := 0
		message := ""
		if sr.Error != nil {
			code = sr.Error.Code
			message = sr.Error.Message
		}
		return nil, nil, nil, newSubsonicError(code, message)
	}

	result := sr.SearchResult3
	songs := make([]Song, 0, len(result.Song))
	for _, song := range result.Song {
		songs = append(songs, Song{
			ID:         song.ID,
			Title:      song.Title,
			Artist:     song.Artist,
			ArtistID:   song.ArtistID,
			Album:      song.Album,
			AlbumID:    song.AlbumID,
			Track:      song.Track,
			DiscNumber: song.DiscNumber,
			Year:       song.Year,
			DurationMs: int(song.Duration*1000 + 0.5),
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
