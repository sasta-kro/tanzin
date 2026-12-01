package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/media"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/ratelimit"
)

// playbackStub serves the source facts and streams the media handler needs:
// getSong with configurable source metadata, a recordable stream endpoint and
// a lyrics endpoint.
type playbackStub struct {
	server    *httptest.Server
	navClient *navidrome.Client
	suffix    atomic.Value // string
	bitRate   atomic.Value // int
	// streamQuery records the last stream request query.
	streamQuery atomic.Value // url.Values
	// streamRange records the last stream request Range header.
	streamRange atomic.Value // string
}

func newPlaybackStub(t *testing.T, suffix string, bitRate int) *playbackStub {
	t.Helper()
	stub := &playbackStub{}
	stub.suffix.Store(suffix)
	stub.bitRate.Store(bitRate)
	stub.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rest/getSong":
			writeSubsonicPayload(w, "song", map[string]any{
				"id": "nd-t1", "title": "Tideglass", "artist": "Kesh Harbor", "artistId": "nd-kesh",
				"album": "Tideglass", "albumId": "nd-tideglass", "track": 1, "discNumber": 1,
				"year": 2026, "duration": 72, "suffix": stub.suffix.Load(), "bitRate": stub.bitRate.Load(),
			})
		case "/rest/getLyricsBySongId":
			writeSubsonicPayload(w, "lyricsList", map[string]any{
				"structuredLyrics": []map[string]any{
					{
						"synced": true, "lang": "xxx", "offset": 0,
						"line": []map[string]any{
							{"start": 1000, "value": "Sail the low water light"},
							{"start": 4500, "value": "Carry the lantern home"},
						},
					},
				},
			})
		case "/rest/stream":
			stub.streamQuery.Store(r.URL.Query())
			stub.streamRange.Store(r.Header.Get("Range"))
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write(make([]byte, 512))
		default:
			writeSubsonicError(w, 0)
		}
	}))
	t.Cleanup(stub.server.Close)

	nav, err := navidrome.NewClient(stub.server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	stub.navClient = nav
	return stub
}

func playbackHandler(t *testing.T, stub *playbackStub) (*Handler, string) {
	t.Helper()
	cfg := testConfig()
	store := newStubStore(fixtureUsers())
	token, err := store.CreateSessionForState(context.Background(), fixtureAliceID.String(), 1)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		cfg:           cfg,
		store:         store,
		nav:           stub.navClient,
		limiter:       ratelimit.New(1000, time.Minute),
		redeemLimiter: ratelimit.New(1000, time.Minute),
		inviteLimiter: ratelimit.New(1000, time.Minute),
		media:         newMediaProxy(stub.navClient, cfg, testLogger()),
		artwork:       newArtworkProxy(stub.navClient, cfg, testLogger()),
		conversions:   media.NewConversionLimiter(1),
		logger:        testLogger(),
	}
	return h, token
}

func authedMediaRequest(t *testing.T, h *Handler, token, target string, rangeHeader string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, target, nil)
	r.Header.Set("Cookie", h.cfg.CookieName+"="+token)
	if rangeHeader != "" {
		r.Header.Set("Range", rangeHeader)
	}
	rec := httptest.NewRecorder()
	servePlaybackRoute(h, rec, r)
	return rec
}

func servePlaybackRoute(h *Handler, rec *httptest.ResponseRecorder, r *http.Request) {
	path := r.URL.Path
	query := r.URL.Query()
	switch {
	case strings.HasPrefix(path, "/api/v1/media/tracks/") && r.Method == http.MethodGet:
		h.GetTrackMedia(rec, r, strings.TrimPrefix(path, "/api/v1/media/tracks/"), genapi.GetTrackMediaParams{
			Quality: qualityParam(query.Get("quality")),
			Accept:  acceptParam(query.Get("accept")),
		})
	case strings.HasPrefix(path, "/api/v1/tracks/") && strings.HasSuffix(path, "/media") && r.Method == http.MethodGet:
		id := genapi.OpaqueTrackId(strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/tracks/"), "/media"))
		h.GetTrackMediaInfo(rec, r, id, genapi.GetTrackMediaInfoParams{
			Quality: qualityParam(query.Get("quality")),
			Accept:  acceptParam(query.Get("accept")),
		})
	case strings.HasPrefix(path, "/api/v1/tracks/") && strings.HasSuffix(path, "/lyrics") && r.Method == http.MethodGet:
		id := genapi.OpaqueTrackId(strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/tracks/"), "/lyrics"))
		h.GetTrackLyrics(rec, r, id)
	default:
		rec.WriteHeader(http.StatusNotFound)
	}
}

func qualityParam(raw string) *genapi.QualityMode {
	if raw == "" {
		return nil
	}
	mode := genapi.QualityMode(raw)
	return &mode
}

func acceptParam(raw string) *string {
	if raw == "" {
		return nil
	}
	return &raw
}

func trackID(raw string) string {
	return navidrome.EncodeOpaqueID(navidrome.KindTrack, raw)
}

func TestMediaInfoReportsDirectAndConverted(t *testing.T) {
	stub := newPlaybackStub(t, "mp3", 128)
	h, token := playbackHandler(t, stub)

	// A compatible MP3 within the Standard ceiling with no hint is direct.
	rec := authedMediaRequest(t, h, token, "/api/v1/tracks/"+trackID("nd-t1")+"/media?quality=standard", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var direct genapi.MediaDelivery
	if err := json.Unmarshal(rec.Body.Bytes(), &direct); err != nil {
		t.Fatal(err)
	}
	if direct.Delivery != genapi.MediaDeliveryDeliveryDirect || direct.RangeSupport != genapi.Full {
		t.Fatalf("expected direct full-range delivery, got %+v", direct)
	}
	if direct.SourceFormat != "mp3" || direct.SourceBitRateKbps == nil || *direct.SourceBitRateKbps != 128 {
		t.Fatalf("source facts missing: %+v", direct)
	}
	if direct.ConversionsLimit != 1 {
		t.Fatalf("expected the single configured conversion slot, got %d", direct.ConversionsLimit)
	}

	// A 320 kbps source above the Standard ceiling converts to MP3 128.
	stub.bitRate.Store(320)
	rec = authedMediaRequest(t, h, token, "/api/v1/tracks/"+trackID("nd-t1")+"/media?quality=standard&accept=mp3,flac", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var converted genapi.MediaDelivery
	if err := json.Unmarshal(rec.Body.Bytes(), &converted); err != nil {
		t.Fatal(err)
	}
	if converted.Delivery != genapi.MediaDeliveryDeliveryConverted || converted.RangeSupport != genapi.Cached {
		t.Fatalf("expected converted cached-range delivery, got %+v", converted)
	}
	if converted.OutputFormat == nil || *converted.OutputFormat != "mp3" {
		t.Fatalf("output format missing: %+v", converted)
	}
	if converted.OutputBitRateKbps == nil || *converted.OutputBitRateKbps != 128 {
		t.Fatalf("output bitrate missing: %+v", converted)
	}
	if converted.Reason == nil || *converted.Reason != genapi.QualityCeiling {
		t.Fatalf("expected the quality-ceiling reason: %+v", converted)
	}
}

func TestMediaInfoRejectsUnknownQualityAndMalformedID(t *testing.T) {
	stub := newPlaybackStub(t, "mp3", 128)
	h, token := playbackHandler(t, stub)

	rec := authedMediaRequest(t, h, token, "/api/v1/tracks/"+trackID("nd-t1")+"/media?quality=lossless", "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown quality must fail with 400, got %d", rec.Code)
	}
	rec = authedMediaRequest(t, h, token, "/api/v1/tracks/not-an-id/media", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("malformed identifier must fail with 404, got %d", rec.Code)
	}
}

func TestMediaConvertedRequestUsesEngineProfileAndReleasesCapacity(t *testing.T) {
	stub := newPlaybackStub(t, "flac", 330)
	h, token := playbackHandler(t, stub)

	rec := authedMediaRequest(t, h, token, "/api/v1/media/tracks/"+trackID("nd-t1")+"?quality=standard", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "audio/mpeg" {
		t.Fatalf("expected relayed audio content type, got %q", ct)
	}
	values, ok := stub.streamQuery.Load().(url.Values)
	if !ok {
		t.Fatal("upstream stream request was not recorded")
	}
	if values.Get("format") != "mp3" || values.Get("maxBitRate") != "128" || values.Get("id") != "nd-t1" {
		t.Fatalf("unexpected upstream stream query: %v", values)
	}
	if h.conversions.Active() != 0 {
		t.Fatalf("conversion slot must release after the response, active=%d", h.conversions.Active())
	}
}

func TestMediaBusyOutcomeWhenCapacityReached(t *testing.T) {
	stub := newPlaybackStub(t, "flac", 330)
	h, token := playbackHandler(t, stub)

	// Hold the single conversion slot as another session would while
	// streaming a conversion.
	h.conversions.TryAcquire()

	rec := authedMediaRequest(t, h, token, "/api/v1/media/tracks/"+trackID("nd-t1")+"?quality=standard", "")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d: %s", rec.Code, rec.Body.String())
	}
	if retry := rec.Header().Get("Retry-After"); retry == "" {
		t.Fatal("busy outcome must carry a Retry-After hint")
	}
	var problem struct {
		Status int    `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatal(err)
	}
	if problem.Status != http.StatusTooManyRequests || problem.Detail == "" {
		t.Fatalf("unexpected problem payload: %+v", problem)
	}

	h.conversions.Release()
	rec = authedMediaRequest(t, h, token, "/api/v1/media/tracks/"+trackID("nd-t1")+"?quality=standard", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("a released slot must let the stream start, got %d", rec.Code)
	}
}

func TestMediaDirectKeepsRawUpstreamAndRangeForwarding(t *testing.T) {
	stub := newPlaybackStub(t, "mp3", 128)
	h, token := playbackHandler(t, stub)

	rec := authedMediaRequest(t, h, token, "/api/v1/media/tracks/"+trackID("nd-t1"), "bytes=100-199")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	values, ok := stub.streamQuery.Load().(url.Values)
	if !ok {
		t.Fatal("upstream stream request was not recorded")
	}
	if values.Get("format") != "raw" {
		t.Fatalf("direct delivery must pin format=raw, got %q", values.Get("format"))
	}
	if got, _ := stub.streamRange.Load().(string); got != "bytes=100-199" {
		t.Fatalf("client range must reach the upstream request, got %q", got)
	}
	if h.conversions.Active() != 0 {
		t.Fatal("direct delivery must not touch conversion capacity")
	}
}

func TestGetTrackLyrics(t *testing.T) {
	stub := newPlaybackStub(t, "mp3", 128)
	h, token := playbackHandler(t, stub)

	rec := authedMediaRequest(t, h, token, "/api/v1/tracks/"+trackID("nd-t1")+"/lyrics", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var lyrics genapi.Lyrics
	if err := json.Unmarshal(rec.Body.Bytes(), &lyrics); err != nil {
		t.Fatal(err)
	}
	if !lyrics.Synced || len(lyrics.Lines) != 2 {
		t.Fatalf("unexpected lyrics payload: %+v", lyrics)
	}
	if lyrics.Lines[0].StartMs == nil || *lyrics.Lines[0].StartMs != 1000 || lyrics.Lines[0].Text != "Sail the low water light" {
		t.Fatalf("unexpected first line: %+v", lyrics.Lines[0])
	}
	if lyrics.Lines[1].StartMs == nil || *lyrics.Lines[1].StartMs != 4500 {
		t.Fatalf("unexpected second line: %+v", lyrics.Lines[1])
	}
}

// The capacity slot covers the encoder's real lifetime: a listener who
// disconnects mid-transfer must not free the slot until the owned upstream
// output has been drained to its end.
func TestConversionSlotCoversEncoderAfterClientDisconnect(t *testing.T) {
	const chunkCount = 6
	const chunkDelay = 90 * time.Millisecond
	const chunkSize = 24 * 1024

	var writeFinishedAt atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		chunk := make([]byte, chunkSize)
		for index := 0; index < chunkCount; index++ {
			_, _ = w.Write(chunk)
			if flusher != nil {
				flusher.Flush()
			}
			time.Sleep(chunkDelay)
		}
		writeFinishedAt.Store(time.Now().UnixNano())
	}))
	defer upstream.Close()

	stub := &playbackStub{}
	stub.suffix.Store("flac")
	stub.bitRate.Store(330)
	stub.server = upstream // the stream endpoint doubles as the engine answer
	t.Cleanup(stub.server.Close)

	nav, err := navidrome.NewClient(stub.server.URL, "Remote-User", "tanzin-api")
	if err != nil {
		t.Fatal(err)
	}
	stub.navClient = nav
	h, token := playbackHandler(t, stub)

	mw := &httpx.Middleware{Logger: testLogger(), TrustedProxyCIDRs: []netip.Prefix{netip.MustParsePrefix("172.28.0.10/32")}}
	route := mw.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		quality := genapi.Standard
		h.GetTrackMedia(w, r, trackID("nd-t1"), genapi.GetTrackMediaParams{Quality: &quality})
	}))
	server := httptest.NewServer(route)
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Cookie", h.cfg.CookieName+"="+token)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("converted request failed: %v", err)
	}
	// Consume roughly one chunk, then abandon the stream mid-transfer.
	buf := make([]byte, chunkSize)
	received := 0
	for received < chunkSize/2 {
		n, rerr := resp.Body.Read(buf)
		received += n
		if rerr != nil {
			break
		}
	}
	cancel()
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if received >= chunkCount*chunkSize {
		t.Fatalf("expected an abandoned mid-transfer read, got %d bytes", received)
	}

	// The slot must free only after the upstream finished writing everything.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if h.conversions.Active() == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if active := h.conversions.Active(); active != 0 {
		t.Fatalf("conversion slot never freed after disconnect, active=%d", active)
	}
	finished := writeFinishedAt.Load()
	if finished == 0 {
		t.Fatal("upstream never finished writing the conversion output")
	}
	if time.Now().UnixNano() < finished {
		t.Fatal("slot freed before the upstream encoder finished its output")
	}
}
