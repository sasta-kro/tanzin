package navidrome

import (
	"encoding/base64"
	"errors"
	"strings"
)

// Public identifiers are namespaced, base64url-encoded upstream identifiers.
// The encoding keeps arbitrary upstream ID characters out of URLs while the
// prefix keeps the resource kind explicit. Clients must treat the result as
// opaque; the mapping is never persisted.
const (
	KindTrack    = "tr"
	KindArtist   = "ar"
	KindAlbum    = "al"
	KindPlaylist = "pl"
)

var ErrInvalidOpaqueID = errors.New("invalid opaque identifier")

const maxRawIDLen = 256

// EncodeOpaqueID encodes a raw upstream identifier into a public opaque ID.
func EncodeOpaqueID(kind, raw string) string {
	return kind + "-" + base64.RawURLEncoding.EncodeToString([]byte(raw))
}

// DecodeOpaqueID decodes a public opaque ID back to its upstream identifier.
// It rejects unknown kinds, invalid base64url data and unreasonably long or
// empty raw identifiers.
func DecodeOpaqueID(id string) (kind string, raw string, err error) {
	prefix, encoded, found := strings.Cut(id, "-")
	if !found || encoded == "" {
		return "", "", ErrInvalidOpaqueID
	}
	switch prefix {
	case KindTrack, KindArtist, KindAlbum, KindPlaylist:
	default:
		return "", "", ErrInvalidOpaqueID
	}
	if len(encoded) > base64.RawURLEncoding.EncodedLen(maxRawIDLen) {
		return "", "", ErrInvalidOpaqueID
	}
	decoded, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return "", "", ErrInvalidOpaqueID
	}
	if len(decoded) == 0 || len(decoded) > maxRawIDLen {
		return "", "", ErrInvalidOpaqueID
	}
	return prefix, string(decoded), nil
}
