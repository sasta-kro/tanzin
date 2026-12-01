package navidrome

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

// lyricPayload builds the engine's lyricsList answer from Go values so the
// fixture JSON stays well-formed.
func lyricPayload(t *testing.T, entries []map[string]any) string {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"subsonic-response": map[string]any{
			"status":     "ok",
			"lyricsList": map[string]any{"structuredLyrics": entries},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(payload)
}

// The lyrics adapter reads the engine's structured lyrics payload, prefers
// the synced entry and normalizes malformed content defensively.
func TestLyricsPrefersSyncedAndAppliesOffset(t *testing.T) {
	body := lyricPayload(t, []map[string]any{
		{
			"synced": false, "lang": "xxx",
			"line": []map[string]any{{"value": "unsynced line"}},
		},
		{
			"synced": true, "lang": "en", "offset": -250,
			"line": []map[string]any{
				{"start": 4500, "value": "second"},
				{"start": 1000, "value": "first"},
				{"start": -900, "value": "clamped"},
			},
		},
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	lyrics, err := client.Lyrics(context.Background(), "alice", "mf-1")
	if err != nil {
		t.Fatal(err)
	}
	if !lyrics.Synced {
		t.Fatal("expected the synced entry to win")
	}
	if len(lyrics.Lines) != 3 {
		t.Fatalf("expected three lines, got %d", len(lyrics.Lines))
	}
	if lyrics.Lines[0].StartMs != 0 || lyrics.Lines[0].Text != "clamped" {
		t.Fatalf("negative start must clamp to zero: %+v", lyrics.Lines[0])
	}
	if lyrics.Lines[1].StartMs != 750 || lyrics.Lines[1].Text != "first" {
		t.Fatalf("offset must apply and lines must sort: %+v", lyrics.Lines[1])
	}
	if lyrics.Lines[2].StartMs != 4250 || lyrics.Lines[2].Text != "second" {
		t.Fatalf("unexpected last line: %+v", lyrics.Lines[2])
	}
}

func TestLyricsMissingAndUnsynced(t *testing.T) {
	var answer atomic.Value // string
	answer.Store(lyricPayload(t, []map[string]any{
		{
			"synced": false,
			"line": []map[string]any{
				{"value": "First plain line"},
				{"value": "  "},
				{"value": "Second plain line"},
			},
		},
	}))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("id") == "mf-none" {
			_, _ = w.Write([]byte(`{"subsonic-response":{"status":"ok","lyricsList":{}}}`))
			return
		}
		body, _ := answer.Load().(string)
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}

	empty, err := client.Lyrics(context.Background(), "alice", "mf-none")
	if err != nil {
		t.Fatal(err)
	}
	if empty.Synced || len(empty.Lines) != 0 {
		t.Fatalf("missing lyrics must be empty and unsynced: %+v", empty)
	}

	plain, err := client.Lyrics(context.Background(), "alice", "mf-plain")
	if err != nil {
		t.Fatal(err)
	}
	if plain.Synced {
		t.Fatal("unsynced content must stay unsynced")
	}
	if len(plain.Lines) != 2 || plain.Lines[0].Text != "First plain line" || plain.Lines[1].Text != "Second plain line" {
		t.Fatalf("blank lines must drop: %+v", plain.Lines)
	}
}

// A synced entry that carries one unstampable line serves whole as unsynced
// instead of breaking the every-line-has-a-start invariant.
func TestLyricsUnstampableLineBreaksSync(t *testing.T) {
	body := lyricPayload(t, []map[string]any{
		{
			"synced": true,
			"line": []map[string]any{
				{"start": 1000, "value": "stamped"},
				{"value": "unstampable"},
			},
		},
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	lyrics, err := client.Lyrics(context.Background(), "alice", "mf-1")
	if err != nil {
		t.Fatal(err)
	}
	if lyrics.Synced {
		t.Fatal("an unstampable line must serve the entry unsynced")
	}
	if len(lyrics.Lines) != 2 || lyrics.Lines[0].Text != "stamped" {
		t.Fatalf("content must survive: %+v", lyrics.Lines)
	}
}

func TestLyricsUnknownTrackMapsDataNotFound(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"subsonic-response":{"status":"failed","error":{"code":70,"message":"data not found"}}}`))
	}))
	defer server.Close()

	client, err := NewClient(server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Lyrics(context.Background(), "alice", "mf-unknown")
	subErr := ParseSubsonicError(err)
	if subErr == nil || subErr.Code != subsonicCodeDataNotFound {
		t.Fatalf("expected subsonic data-not-found, got %v", err)
	}
}

// The converted stream request carries only the validated codec, ceiling and
// identity, with the ceiling rendered as a plain integer.
func TestNewConvertedStreamRequestCarriesValidatedInputs(t *testing.T) {
	client, err := NewClient("http://navidrome:4533", "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	req, err := client.NewConvertedStreamRequest(context.Background(), "alice", "mf-1", "mp3", 128)
	if err != nil {
		t.Fatal(err)
	}
	if got := req.Header.Get("Remote-User"); got != "alice" {
		t.Fatalf("identity header missing: %q", got)
	}
	query := req.URL.Query()
	if query.Get("format") != "mp3" || query.Get("maxBitRate") != "128" || query.Get("id") != "mf-1" {
		t.Fatalf("unexpected upstream query: %v", query)
	}
}
