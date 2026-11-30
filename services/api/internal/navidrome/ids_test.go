package navidrome

import (
	"errors"
	"testing"
)

func TestOpaqueIDRoundTrip(t *testing.T) {
	raw := "mf-3f2b8d5e7a1c4e9f0b6d2a8c4e1f7b3d"
	encoded := EncodeOpaqueID(KindTrack, raw)
	if encoded[:3] != "tr-" {
		t.Fatalf("expected tr- prefix, got %q", encoded[:min(3, len(encoded))])
	}
	kind, decoded, err := DecodeOpaqueID(encoded)
	if err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	if kind != KindTrack || decoded != raw {
		t.Fatalf("round trip mismatch: kind=%s raw=%q decoded=%q", kind, raw, decoded)
	}
}

func TestOpaqueIDRejectsInvalid(t *testing.T) {
	cases := []string{
		"",
		"tr-",
		"tr-!!!",
		"xx-dGVzdA",
		"-dGVzdA",
		"notOpaqueAtAll",
		"tr-" + string(make([]byte, 0)),
	}
	for _, tc := range cases {
		if _, _, err := DecodeOpaqueID(tc); !errors.Is(err, ErrInvalidOpaqueID) {
			t.Fatalf("expected ErrInvalidOpaqueID for %q, got %v", tc, err)
		}
	}
}

func TestOpaqueIDRejectsOverlongRaw(t *testing.T) {
	long := make([]byte, maxRawIDLen+1)
	for i := range long {
		long[i] = 'a'
	}
	encoded := EncodeOpaqueID(KindTrack, string(long))
	if _, _, err := DecodeOpaqueID(encoded); !errors.Is(err, ErrInvalidOpaqueID) {
		t.Fatalf("expected ErrInvalidOpaqueID for overlong raw id")
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
