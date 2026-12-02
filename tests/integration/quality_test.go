package integration

// Increment 05 checks: quality modes through the public Nginx path, the
// delivery decision endpoint, bounded conversion capacity, and lyrics.
// Cache state persists on the shared stack, so converted-delivery assertions
// accept both engine states and always verify the cached range behavior.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// curlImage is the in-network probe client, matching the increment 01 probe.
const curlImage = "curlimages/curl:8.17.0"

const mp3FixtureRelative = "albums/Hana Ferro/Wool and Neon/03 Copper Kettle.mp3"

type mediaDeliveryResponse struct {
	TrackID           string  `json:"trackId"`
	Quality           string  `json:"quality"`
	Delivery          string  `json:"delivery"`
	RangeSupport      string  `json:"rangeSupport"`
	SourceFormat      string  `json:"sourceFormat"`
	SourceBitRateKbps *int    `json:"sourceBitRateKbps"`
	OutputFormat      *string `json:"outputFormat"`
	OutputBitRateKbps *int    `json:"outputBitRateKbps"`
	Reason            *string `json:"reason"`
	ConversionsActive int     `json:"conversionsActive"`
	ConversionsLimit  int     `json:"conversionsLimit"`
}

type lyricsResponse struct {
	Synced bool             `json:"synced"`
	Lines  []lyricsLineBody `json:"lines"`
}

type lyricsLineBody struct {
	StartMs *int   `json:"startMs"`
	Text    string `json:"text"`
}

func mp3TrackID(t *testing.T) string {
	t.Helper()
	cookie := session(t, userAlice, passAlice)
	track := findTrack(t, cookie, "Copper Kettle", "Copper Kettle")
	id, _ := track["id"].(string)
	if id == "" {
		t.Fatal("track id missing")
		return ""
	}
	return id
}

func streamQuality(t *testing.T, cookie *http.Cookie, target string, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	return authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+target, cookie, headers)
}

func checksum(t *testing.T, body []byte) string {
	t.Helper()
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// Original keeps a source the client can play untouched: fixture checksum,
// source content type and byte range support.
func TestQualityOriginalPassthrough(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	trackID := flacTrackID(t)

	fixtureBytes, err := os.ReadFile(fixturePath(t, flacFixtureRelative))
	if err != nil {
		t.Fatal(err)
	}

	resp, body := streamQuality(t, cookie, trackID+"?quality=original&accept=mp3,flac", nil)
	expectStatus(t, resp, http.StatusOK, "original with capability hint", body)
	if ct := resp.Header.Get("Content-Type"); ct != "audio/flac" {
		t.Fatalf("expected the source content type, got %q", ct)
	}
	if got := resp.Header.Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("expected Accept-Ranges bytes on direct delivery, got %q", got)
	}
	if checksum(t, body) != checksum(t, fixtureBytes) {
		t.Fatal("Original delivery must preserve the source checksum")
	}
}

// A supported source already within the selected ceiling is delivered
// directly, never re-encoded.
func TestQualityStandardDirectWithinCeiling(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	trackID := mp3TrackID(t)

	fixtureBytes, err := os.ReadFile(fixturePath(t, mp3FixtureRelative))
	if err != nil {
		t.Fatal(err)
	}

	resp, body := streamQuality(t, cookie, trackID+"?quality=standard", nil)
	expectStatus(t, resp, http.StatusOK, "standard within ceiling", body)
	if ct := resp.Header.Get("Content-Type"); ct != "audio/mpeg" {
		t.Fatalf("expected audio/mpeg, got %q", ct)
	}
	if got := resp.Header.Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("expected byte range support on direct delivery, got %q", got)
	}
	if checksum(t, body) != checksum(t, fixtureBytes) {
		t.Fatal("a source within the ceiling must stream with its original checksum")
	}

	// Original without a capability hint keeps the increment 01 passthrough.
	resp, body = streamQuality(t, cookie, trackID, nil)
	expectStatus(t, resp, http.StatusOK, "original default", body)
	if checksum(t, body) != checksum(t, fixtureBytes) {
		t.Fatal("Original default must stay a passthrough for plain API clients")
	}
}

// A source above the ceiling converts on demand: MP3 output at the requested
// bitrate, range support only once the engine has cached the conversion.
func TestQualityConvertedDelivery(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	trackID := flacTrackID(t)

	// Standard: FLAC 330 kbps source under the 128 kbps ceiling.
	resp, body := streamQuality(t, cookie, trackID+"?quality=standard", nil)
	expectStatus(t, resp, http.StatusOK, "standard converted", body)
	if ct := resp.Header.Get("Content-Type"); ct != "audio/mpeg" {
		t.Fatalf("expected the conversion output content type, got %q", ct)
	}
	// 180s at approximately 128 kbps: a gross bound, not an exact measure.
	if len(body) < 2_400_000 || len(body) > 3_300_000 {
		t.Fatalf("standard conversion size %d does not match the 128 kbps profile", len(body))
	}
	verifyConvertedRangeBehavior(t, trackID+"?quality=standard", resp.Header.Get("Accept-Ranges"))

	// Data saver: same source under the 64 kbps ceiling.
	resp, body = streamQuality(t, cookie, trackID+"?quality=datasaver", nil)
	expectStatus(t, resp, http.StatusOK, "datasaver converted", body)
	if ct := resp.Header.Get("Content-Type"); ct != "audio/mpeg" {
		t.Fatalf("expected the conversion output content type, got %q", ct)
	}
	if len(body) < 1_100_000 || len(body) > 1_700_000 {
		t.Fatalf("data saver conversion size %d does not match the 64 kbps profile", len(body))
	}
	verifyConvertedRangeBehavior(t, trackID+"?quality=datasaver", resp.Header.Get("Accept-Ranges"))
}

// verifyConvertedRangeBehavior pins the cold and cached seek behavior of a
// converted stream: cold conversions answer 200 without byte ranges and
// cannot jump; once cached, satisfiable ranges answer 206.
func verifyConvertedRangeBehavior(t *testing.T, target, acceptRanges string) {
	t.Helper()
	cookie := session(t, userAlice, passAlice)
	switch acceptRanges {
	case "none":
		// Cold live conversion at response time: no range support by design.
		// The engine tees the encode into its cache independently of client
		// reads, so the follow-up range request may still find the stream
		// cold (200) or the freshly completed cached output (206); both are
		// documented outcomes and the tail assert pins the cached state.
		resp, body := authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+target, cookie, map[string]string{"Range": "bytes=0-99"})
		switch resp.StatusCode {
		case http.StatusOK:
			if got := resp.Header.Get("Accept-Ranges"); got != "none" {
				t.Fatalf("cold converted stream must not advertise ranges, got %q", got)
			}
		case http.StatusPartialContent:
			if !strings.HasPrefix(resp.Header.Get("Content-Range"), "bytes 0-99/") {
				t.Fatalf("cached converted range must carry Content-Range, got %q", resp.Header.Get("Content-Range"))
			}
			if len(body) != 100 {
				t.Fatalf("expected 100 bytes from the cached conversion, got %d", len(body))
			}
		default:
			t.Fatalf("unexpected range attempt status %d on a cold converted stream", resp.StatusCode)
		}
	case "bytes":
		// Already cached: ranges are honored immediately.
	default:
		t.Fatalf("unexpected Accept-Ranges value %q on a converted stream", acceptRanges)
	}

	// After the full stream the conversion is cached: ranges answer 206.
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/media/tracks/"+target, cookie, map[string]string{"Range": "bytes=0-99"})
	expectStatus(t, resp, http.StatusPartialContent, "cached converted range", body)
	contentRange := resp.Header.Get("Content-Range")
	if !strings.HasPrefix(contentRange, "bytes 0-99/") {
		t.Fatalf("expected a cached Content-Range, got %q", contentRange)
	}
	if len(body) != 100 {
		t.Fatalf("expected 100 bytes from the cached conversion, got %d", len(body))
	}
}

// The delivery decision endpoint reports the plan without starting work.
func TestTrackMediaInfo(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	flacID := flacTrackID(t)
	mp3ID := mp3TrackID(t)

	fetch := func(trackID, query string) mediaDeliveryResponse {
		t.Helper()
		resp, body := authedRequest(t, http.MethodGet, "/api/v1/tracks/"+trackID+"/media"+query, cookie, nil)
		expectStatus(t, resp, http.StatusOK, "media info", body)
		var info mediaDeliveryResponse
		if err := json.Unmarshal(body, &info); err != nil {
			t.Fatalf("decoding media info: %v (%s)", err, truncate(string(body)))
		}
		return info
	}

	// FLAC under Standard with an MP3-only client: converted for the source
	// format, MP3 at the ceiling, ranges only once cached.
	info := fetch(flacID, "?quality=standard&accept=mp3")
	if info.Delivery != "converted" || info.RangeSupport != "cached" {
		t.Fatalf("expected converted cached delivery, got %+v", info)
	}
	if info.Reason == nil || *info.Reason != "source-format" {
		t.Fatalf("expected the source-format reason, got %+v", info)
	}
	if info.OutputFormat == nil || *info.OutputFormat != "mp3" {
		t.Fatalf("expected the MP3 output profile, got %+v", info)
	}
	if info.OutputBitRateKbps == nil || *info.OutputBitRateKbps != 128 {
		t.Fatalf("expected the 128 kbps ceiling, got %+v", info)
	}
	if info.SourceFormat != "flac" || info.SourceBitRateKbps == nil || *info.SourceBitRateKbps != 330 {
		t.Fatalf("source facts missing: %+v", info)
	}
	if info.ConversionsLimit != 1 {
		t.Fatalf("expected the single conservative conversion slot, got %d", info.ConversionsLimit)
	}

	// FLAC under Original with a FLAC-capable client: direct source bytes.
	info = fetch(flacID, "?quality=original&accept=mp3,flac")
	if info.Delivery != "direct" || info.RangeSupport != "full" {
		t.Fatalf("expected direct full-range delivery, got %+v", info)
	}
	if info.OutputFormat != nil || info.Reason != nil {
		t.Fatalf("direct delivery must carry no conversion fields: %+v", info)
	}

	// MP3 under Data saver: format supported, ceiling exceeded.
	info = fetch(mp3ID, "?quality=datasaver")
	if info.Delivery != "converted" {
		t.Fatalf("expected conversion under the data saver ceiling, got %+v", info)
	}
	if info.Reason == nil || *info.Reason != "quality-ceiling" {
		t.Fatalf("expected the quality-ceiling reason, got %+v", info)
	}
	if info.OutputBitRateKbps == nil || *info.OutputBitRateKbps != 64 {
		t.Fatalf("expected the 64 kbps ceiling, got %+v", info)
	}

	// MP3 within the Standard ceiling: direct.
	info = fetch(mp3ID, "?quality=standard")
	if info.Delivery != "direct" {
		t.Fatalf("a 128 kbps source within the 128 kbps ceiling must stay direct: %+v", info)
	}

	// Failure modes match the catalog contract.
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/tracks/"+base64url("mf-nope")+"/media", cookie, nil)
	expectStatus(t, resp, http.StatusNotFound, "unknown track info", body)
	resp, body = authedRequest(t, http.MethodGet, "/api/v1/tracks/"+flacID+"/media?quality=lossless", cookie, nil)
	expectStatus(t, resp, http.StatusBadRequest, "unknown quality info", body)
	resp, body = doRequest(t, http.MethodGet, "/api/v1/tracks/"+flacID+"/media", nil, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "unauthenticated media info", body)
}

// holdConversionInNetwork starts a throttled converted request from inside
// the Compose network, where real TCP backpressure applies. Host-side
// clients cannot hold a slot: Docker Desktop's forwarded port buffers whole
// responses, so the handler always finishes fast from the host.
func holdConversionInNetwork(t *testing.T, cookie *http.Cookie, target string, maxSeconds float64) {
	t.Helper()
	network := composeNetwork(t)
	command := exec.Command("docker", "run", "--rm", "--network", network, curlImage,
		"--limit-rate", "20k", "--max-time", strconv.FormatFloat(maxSeconds, 'f', -1, 64), "-sS", "-o", "/dev/null",
		"-H", "Cookie: "+cookie.Name+"="+cookie.Value,
		"http://api:8080/api/v1/media/tracks/"+target)
	if err := command.Start(); err != nil {
		t.Fatalf("starting in-network holder: %v", err)
	}
	t.Cleanup(func() { _ = command.Wait() })
}

func waitForConversionHolder(t *testing.T, cookie *http.Cookie, trackID string) {
	t.Helper()
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		resp, body := authedRequest(t, http.MethodGet, "/api/v1/tracks/"+trackID+"/media?quality=datasaver", cookie, nil)
		expectStatus(t, resp, http.StatusOK, "conversion capacity", body)
		var info mediaDeliveryResponse
		decodeJSON(t, body, &info)
		if info.ConversionsActive == 1 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("in-network stream did not acquire the conversion slot")
}

// clearTranscodeCache empties the engine's conversion cache so the next
// conversions are genuinely cold. The cache holds derived output only, never
// listener data.
func clearTranscodeCache(t *testing.T) {
	t.Helper()
	composeFile := filepath.Join("..", "..", "compose.yml")
	command := exec.Command("docker", "compose", "-f", composeFile, "exec", "-T", "navidrome",
		"sh", "-c", "rm -rf /data/cache/transcoding/*")
	if out, err := command.CombinedOutput(); err != nil {
		t.Fatalf("clearing transcode cache: %v (%s)", err, strings.TrimSpace(string(out)))
	}
}

// navidromeLogLines returns recent engine log lines for evidence checks.
func navidromeLogLines(t *testing.T, since string) string {
	t.Helper()
	composeFile := filepath.Join("..", "..", "compose.yml")
	ps := exec.Command("docker", "compose", "-f", composeFile, "ps", "-q", "navidrome")
	out, err := ps.Output()
	if err != nil {
		t.Fatalf("resolving navidrome container: %v", err)
	}
	containerID := strings.TrimSpace(string(out))
	logs := exec.Command("docker", "logs", "--since", since, containerID)
	logOut, err := logs.CombinedOutput()
	if err != nil {
		t.Fatalf("reading navidrome logs: %v", err)
	}
	return string(logOut)
}

func trackIDFor(t *testing.T, cookie *http.Cookie, query, title string) string {
	t.Helper()
	track := findTrack(t, cookie, query, title)
	id, _ := track["id"].(string)
	if id == "" {
		t.Fatalf("track %q not found", title)
	}
	return id
}

// composeNetwork resolves the compose edge network from the running API
// container so the holder joins the same network as the service.
func composeNetwork(t *testing.T) string {
	t.Helper()
	composeFile := filepath.Join("..", "..", "compose.yml")
	ps := exec.Command("docker", "compose", "-f", composeFile, "ps", "-q", "api")
	out, err := ps.Output()
	if err != nil {
		t.Fatalf("resolving api container: %v", err)
	}
	containerID := strings.TrimSpace(string(out))
	if containerID == "" {
		t.Fatal("api container is not running")
	}
	inspect := exec.Command("docker", "inspect", "-f",
		"{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", containerID)
	network, err := inspect.Output()
	if err != nil {
		t.Fatalf("resolving compose network: %v", err)
	}
	fields := strings.Fields(strings.TrimSpace(string(network)))
	if len(fields) == 0 {
		t.Fatal("api container has no compose network")
	}
	return fields[0]
}

// The global conversion bound fails fast with a usable busy outcome while
// direct delivery keeps working, and capacity frees again on release.
func TestConversionCapacityBusyAndRelease(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	flacID := flacTrackID(t)

	// One throttled in-network converted stream holds the single slot past
	// the probe window even on a fast machine.
	holdConversionInNetwork(t, cookie, flacID+"?quality=standard", 4)
	waitForConversionHolder(t, cookie, flacID)

	// A competing converted request is busy and carries a retry hint.
	resp, body := streamQuality(t, cookie, flacID+"?quality=datasaver", nil)
	expectStatus(t, resp, http.StatusTooManyRequests, "conversion beyond the bound", body)
	problem := readProblem(t, resp)
	if problem.Detail == "" {
		t.Fatalf("busy outcome must explain itself: %+v", problem)
	}
	if retry := resp.Header.Get("Retry-After"); retry == "" {
		t.Fatal("busy outcome must carry Retry-After")
	}

	// Direct delivery is unaffected by conversion capacity.
	mp3ID := mp3TrackID(t)
	fixtureBytes, err := os.ReadFile(fixturePath(t, mp3FixtureRelative))
	if err != nil {
		t.Fatal(err)
	}
	directResp, directBody := streamQuality(t, cookie, mp3ID, nil)
	expectStatus(t, directResp, http.StatusOK, "direct while busy", directBody)
	if checksum(t, directBody) != checksum(t, fixtureBytes) {
		t.Fatal("direct delivery must stay intact while conversions are busy")
	}

	// The holder ends with its own --max-time; the drain finishes soon after
	// and the retry poll waits for the freed slot.
	deadline := time.Now().Add(12 * time.Second)
	for {
		resp, body = streamQuality(t, cookie, flacID+"?quality=datasaver", nil)
		if resp.StatusCode == http.StatusOK {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("conversion capacity never freed, last status %d (%s)", resp.StatusCode, truncate(string(body)))
		}
		time.Sleep(300 * time.Millisecond)
	}
	if len(body) < 1_100_000 || len(body) > 1_700_000 {
		t.Fatalf("released conversion size %d does not match the 64 kbps profile", len(body))
	}
}

// decodeLyrics parses a fresh response. Each block must decode into a new
// value: encoding/json fills existing struct slots without zeroing them, so
// a reused value would keep pointer fields from the previous payload.
func decodeLyrics(t *testing.T, body []byte) lyricsResponse {
	t.Helper()
	var lyrics lyricsResponse
	if err := json.Unmarshal(body, &lyrics); err != nil {
		t.Fatalf("decoding lyrics %q: %v", truncate(string(body)), err)
	}
	return lyrics
}

// Lyrics surface the engine content as untrusted text with sync state.
func TestTrackLyrics(t *testing.T) {
	cookie := session(t, userAlice, passAlice)

	tideglass := findTrack(t, cookie, "Tideglass", "Tideglass")
	tideglassID, _ := tideglass["id"].(string)

	fetch := func(trackID string) (*http.Response, []byte) {
		t.Helper()
		return authedRequest(t, http.MethodGet, "/api/v1/tracks/"+trackID+"/lyrics", cookie, nil)
	}

	// Synced fixture: ordered lines with start offsets against the clock.
	resp, body := fetch(tideglassID)
	expectStatus(t, resp, http.StatusOK, "synced lyrics", body)
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("expected JSON lyrics, got %q", ct)
	}
	lyrics := decodeLyrics(t, body)
	if !lyrics.Synced || len(lyrics.Lines) < 8 {
		t.Fatalf("expected synced lyrics with several lines, got synced=%v lines=%d", lyrics.Synced, len(lyrics.Lines))
	}
	previous := -1
	for _, line := range lyrics.Lines {
		if line.StartMs == nil || line.Text == "" {
			t.Fatalf("synced lines need starts and text: %+v", line)
		}
		if *line.StartMs < previous {
			t.Fatalf("synced lines must arrive ordered: %d after %d", *line.StartMs, previous)
		}
		previous = *line.StartMs
	}

	// Unsynced fixture: plain text without starts.
	plain := findTrack(t, cookie, "Low Water Light", "Low Water Light")
	plainID, _ := plain["id"].(string)
	_, body = fetch(plainID)
	lyrics = decodeLyrics(t, body)
	if lyrics.Synced || len(lyrics.Lines) != 3 {
		t.Fatalf("expected three unsynced lines, got synced=%v lines=%d", lyrics.Synced, len(lyrics.Lines))
	}
	for _, line := range lyrics.Lines {
		if line.StartMs != nil || line.Text == "" {
			t.Fatalf("unsynced lines carry no starts: %+v", line)
		}
	}

	// Malformed stamps never break the endpoint: the absurd stamp survives as
	// content and the valid tail line still syncs.
	broken := findTrack(t, cookie, "Ballast Hymn", "Ballast Hymn")
	brokenID, _ := broken["id"].(string)
	_, body = fetch(brokenID)
	lyrics = decodeLyrics(t, body)
	if len(lyrics.Lines) < 2 {
		t.Fatalf("expected the malformed fixture to keep its parseable lines: %+v", lyrics)
	}

	// A track without lyrics answers with an empty list, not an error.
	none := findTrack(t, cookie, "North Pier", "North Pier")
	noneID, _ := none["id"].(string)
	_, body = fetch(noneID)
	lyrics = decodeLyrics(t, body)
	if lyrics.Synced || len(lyrics.Lines) != 0 {
		t.Fatalf("expected empty unsynced lyrics, got %+v", lyrics)
	}

	// Failure modes.
	resp, body = fetch(base64url("mf-nope"))
	expectStatus(t, resp, http.StatusNotFound, "unknown track lyrics", body)
	resp, body = doRequest(t, http.MethodGet, "/api/v1/tracks/"+tideglassID+"/lyrics", nil, nil)
	expectStatus(t, resp, http.StatusUnauthorized, "unauthenticated lyrics", body)
}

// The conversion slot covers the encoder's real lifetime across a client
// disconnect: a cold encode abandoned mid-flight keeps the slot busy for a
// different cold request until the owned upstream drain reaches the
// encoder's end, and the engine evidence shows the abandoned conversion
// finished into the cache. Cache state makes or breaks the cold evidence, so
// the transcode cache starts cleared for this test only.
func TestConversionBoundSurvivesDisconnect(t *testing.T) {
	cookie := session(t, userAlice, passAlice)
	woolID := flacTrackID(t)
	ballastID := trackIDFor(t, cookie, "Ballast", "Ballast Hymn")

	clearTranscodeCache(t)

	// One actual cold encode, abandoned mid-flight by its only listener.
	holdConversionInNetwork(t, cookie, woolID+"?quality=standard", 0.5)
	waitForConversionHolder(t, cookie, woolID)
	time.Sleep(550 * time.Millisecond)

	// Promptly after the disconnect the encoder is still running under the
	// slot: a different cold conversion is busy.
	busySeen := false
	var busyResp *http.Response
	var busyBody []byte
	for attempt := 0; attempt < 4; attempt++ {
		busyResp, busyBody = streamQuality(t, cookie, ballastID+"?quality=datasaver", nil)
		if busyResp.StatusCode == http.StatusTooManyRequests {
			busySeen = true
			break
		}
		time.Sleep(120 * time.Millisecond)
	}
	if !busySeen {
		t.Fatalf("expected a busy outcome while the abandoned encode drains, got %d (%s)",
			busyResp.StatusCode, truncate(string(busyBody)))
	}
	problem := readProblem(t, busyResp)
	if problem.Detail == "" {
		t.Fatalf("busy outcome must explain itself: %+v", problem)
	}
	if retry := busyResp.Header.Get("Retry-After"); retry == "" {
		t.Fatal("busy outcome must carry Retry-After")
	}

	// The drain reaches the encoder's end and the slot frees: the different
	// cold request then succeeds.
	deadline := time.Now().Add(15 * time.Second)
	var released *http.Response
	var releasedBody []byte
	for {
		released, releasedBody = streamQuality(t, cookie, ballastID+"?quality=datasaver", nil)
		if released.StatusCode == http.StatusOK {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("conversion capacity never freed after the drain, last status %d (%s)",
				released.StatusCode, truncate(string(releasedBody)))
		}
		time.Sleep(300 * time.Millisecond)
	}
	// 18s at the 64 kbps profile: a gross bound around 144 KB.
	if len(releasedBody) < 100_000 || len(releasedBody) > 200_000 {
		t.Fatalf("released conversion size %d does not match the 64 kbps profile", len(releasedBody))
	}

	// Engine evidence: the abandoned cold encode completed into the cache.
	// The re-request must be served from cache (definitive Content-Length
	// and a cached=true engine log line for the same track).
	served, servedBody := streamQuality(t, cookie, woolID+"?quality=standard", nil)
	expectStatus(t, served, http.StatusOK, "abandoned conversion re-serve", servedBody)
	if served.ContentLength != 2882448 {
		t.Fatalf("expected the completed cached conversion length, got %d", served.ContentLength)
	}
	logs := navidromeLogLines(t, "3m")
	if !strings.Contains(logs, `title="Wool and Neon"`) || !strings.Contains(logs, "cached=true") {
		t.Fatalf("expected engine evidence of the completed cold encode, got logs: %s", truncate(logs))
	}
	// Both the cold start and the cached re-serve must appear for the track.
	if !strings.Contains(logs, "cached=false") {
		t.Fatal("expected engine evidence of the original cold encode")
	}
}
