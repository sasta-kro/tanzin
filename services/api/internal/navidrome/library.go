// Playlist and liked-track operations of the music engine adapter. The
// engine is the single source of truth for both: Tanzin never mirrors
// playlist or favorite state in PostgreSQL, it authorizes, translates and
// relays.
//
// Verified against the pinned engine release (0.65.0):
//   - createPlaylist with playlistId and repeated songId parameters replaces
//     the entries with the exact ordered list, preserving repeated tracks as
//     distinct entries. A songId the engine does not recognize is silently
//     dropped and EMPTIES the playlist, so callers must resolve every entry
//     through GetSong before relaying a replacement.
//   - getPlaylists and getPlaylist only expose the requesting user's own
//     playlists; foreign playlists fail with the data-not-found code. Tanzin
//     still authorizes against the mapped owner instead of relying on the
//     engine alone.
//   - every mutation advances the playlist's changed marker with nanosecond
//     precision, which the Tanzin revision token is derived from.
package navidrome

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"sort"
	"strconv"
	"time"
)

// playlistEntryMax matches the contract bound for one replacement.
const playlistEntryMax = 1000

// Playlist is the summary view of an engine playlist.
type Playlist struct {
	ID         string
	Name       string
	TrackCount int
	DurationMs int
	Owner      string
	Created    time.Time
	Changed    time.Time
}

// PlaylistEntries is a playlist with its songs in play order.
type PlaylistEntries struct {
	Playlist
	Entries []Song
}

// Revision derives the opaque optimistic-concurrency token from the engine's
// change marker. The marker advances on every mutation with nanosecond
// precision, so any edit a client did not observe invalidates the revision it
// holds. Hashing keeps the token opaque and width-bounded.
func PlaylistRevision(changed time.Time) string {
	sum := sha256.Sum256([]byte("tanzin-playlist:" + strconv.FormatInt(changed.UnixNano(), 10)))
	return hex.EncodeToString(sum[:])[:32]
}

type playlistsEnvelope struct {
	Playlist []playlistHeader `json:"playlist"`
}

type playlistSummaryEnvelope struct {
	playlistHeader
}

type playlistDetailEnvelope struct {
	playlistHeader
	Entry []searchSong `json:"entry"`
}

type playlistHeader struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	SongCount int     `json:"songCount"`
	Duration  float64 `json:"duration"`
	Owner     string  `json:"owner"`
	Created   string  `json:"created"`
	Changed   string  `json:"changed"`
}

type starredEnvelope struct {
	Song []searchSong `json:"song"`
}

func playlistFromHeader(header playlistHeader) Playlist {
	return Playlist{
		ID:         header.ID,
		Name:       header.Name,
		TrackCount: header.SongCount,
		DurationMs: int(header.Duration*1000 + 0.5),
		Owner:      header.Owner,
		Created:    parseEngineTime(header.Created),
		Changed:    parseEngineTime(header.Changed),
	}
}

// parseEngineTime reads the engine's RFC 3339 timestamps. An unparsable or
// empty marker degrades to the zero time; the revision token then differs
// from any real marker, which fails closed toward conflict responses.
func parseEngineTime(raw string) time.Time {
	if raw == "" {
		return time.Time{}
	}
	parsed, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}
	}
	return parsed
}

// Playlists lists the mapped user's own playlists, most recently changed
// first.
func (c *Client) Playlists(ctx context.Context, username string) ([]Playlist, error) {
	var envelope playlistsEnvelope
	if err := c.fetchInto(ctx, "getPlaylists", url.Values{}, username, "playlists", &envelope); err != nil {
		return nil, err
	}
	playlists := make([]Playlist, 0, len(envelope.Playlist))
	for _, entry := range envelope.Playlist {
		playlists = append(playlists, playlistFromHeader(entry))
	}
	sort.SliceStable(playlists, func(i, j int) bool {
		return playlists[i].Changed.After(playlists[j].Changed)
	})
	return playlists, nil
}

// PlaylistDetail returns one playlist with its entries in play order. The
// engine restricts playlist reads to the owner; the caller still compares
// the owner against the mapped identity.
func (c *Client) PlaylistDetail(ctx context.Context, username, playlistID string) (PlaylistEntries, error) {
	var envelope playlistDetailEnvelope
	params := url.Values{}
	params.Set("id", playlistID)
	if err := c.fetchInto(ctx, "getPlaylist", params, username, "playlist", &envelope); err != nil {
		return PlaylistEntries{}, err
	}
	detail := PlaylistEntries{
		Playlist: playlistFromHeader(envelope.playlistHeader),
		Entries:  make([]Song, 0, len(envelope.Entry)),
	}
	for _, child := range envelope.Entry {
		detail.Entries = append(detail.Entries, songFromChild(child))
	}
	return detail, nil
}

// CreatePlaylist creates an empty playlist owned by the mapped user and
// returns it.
func (c *Client) CreatePlaylist(ctx context.Context, username, name string) (Playlist, error) {
	params := url.Values{}
	params.Set("name", name)
	var envelope playlistSummaryEnvelope
	if err := c.fetchInto(ctx, "createPlaylist", params, username, "playlist", &envelope); err != nil {
		return Playlist{}, err
	}
	return playlistFromHeader(envelope.playlistHeader), nil
}

// RenamePlaylist renames one owned playlist. The engine answers with an
// empty success body, so this uses the envelope-only request path.
func (c *Client) RenamePlaylist(ctx context.Context, username, playlistID, name string) error {
	params := url.Values{}
	params.Set("playlistId", playlistID)
	params.Set("name", name)
	_, err := c.do(ctx, "updatePlaylist", params, username)
	return err
}

// DeletePlaylist deletes one owned playlist.
func (c *Client) DeletePlaylist(ctx context.Context, username, playlistID string) error {
	params := url.Values{}
	params.Set("id", playlistID)
	_, err := c.do(ctx, "deletePlaylist", params, username)
	return err
}

// ReplacePlaylistEntries overwrites the playlist entries with tracks in the
// given order, keeping repeated tracks as distinct entries. Callers must
// have resolved every identifier with TrackDetail first: the engine drops
// unrecognized identifiers and would silently empty the playlist.
func (c *Client) ReplacePlaylistEntries(ctx context.Context, username, playlistID string, trackIDs []string) error {
	params := url.Values{}
	params.Set("playlistId", playlistID)
	for _, trackID := range trackIDs {
		params.Add("songId", trackID)
	}
	_, err := c.do(ctx, "createPlaylist", params, username)
	return err
}

// LikedTracks returns the mapped user's liked songs, newest liked first.
func (c *Client) LikedTracks(ctx context.Context, username string) ([]Song, error) {
	var envelope starredEnvelope
	if err := c.fetchInto(ctx, "getStarred2", url.Values{}, username, "starred2", &envelope); err != nil {
		return nil, err
	}
	songs := make([]Song, 0, len(envelope.Song))
	for _, child := range envelope.Song {
		songs = append(songs, songFromChild(child))
	}
	return songs, nil
}

// LikeTrack marks one song liked for the mapped user.
func (c *Client) LikeTrack(ctx context.Context, username, trackID string) error {
	params := url.Values{}
	params.Set("id", trackID)
	_, err := c.do(ctx, "star", params, username)
	return err
}

// UnlikeTrack removes the liked mark. Unliking a track that is not liked is
// accepted by the engine as a no-op.
func (c *Client) UnlikeTrack(ctx context.Context, username, trackID string) error {
	params := url.Values{}
	params.Set("id", trackID)
	_, err := c.do(ctx, "unstar", params, username)
	return err
}
