package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/config"
	"tanzin/api/internal/media"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
	"tanzin/api/internal/requestid"
)

// upstreamRequestKey carries the pre-validated upstream media request through
// the proxy rewrite step.
type upstreamRequestKey struct{}

// navidromeSubsonicCodeDataNotFound is the Subsonic error code for a missing
// resource, e.g. an unknown stream identifier.
const navidromeSubsonicCodeDataNotFound = 70

// mediaProxy streams a Navidrome binary response to the client. It forwards
// byte ranges and cancellation, strips every client-supplied identity header,
// and prevents shared caching and upstream cookies on protected media
// responses. The streamPrefix selects which upstream content type is relayed
// as a stream; JSON failure envelopes are always mapped to problem responses.
type mediaProxy struct {
	proxy        *httputil.ReverseProxy
	logger       *slog.Logger
	streamPrefix string
}

func newMediaProxy(nav *navidrome.Client, cfg config.Config, logger *slog.Logger) *mediaProxy {
	return newStreamProxy(nav, cfg, logger, "audio/")
}

func newArtworkProxy(nav *navidrome.Client, cfg config.Config, logger *slog.Logger) *mediaProxy {
	return newStreamProxy(nav, cfg, logger, "image/")
}

func newStreamProxy(nav *navidrome.Client, cfg config.Config, logger *slog.Logger, streamPrefix string) *mediaProxy {
	p := &mediaProxy{logger: logger, streamPrefix: streamPrefix}
	p.proxy = &httputil.ReverseProxy{
		// The proxy bypasses the navidrome.Client request helpers, so it must
		// still use the same private transport with its bounded connection
		// and response-header waits and unrestricted body lifetime.
		Transport: nav.Transport(),
		Rewrite: func(pr *httputil.ProxyRequest) {
			// The stored request was constructed from validated inputs only:
			// the mapped identity and the opaque-decoded track ID. Replacing
			// the outbound request wholesale drops every client-supplied
			// identity, authentication and forwarding header.
			stored, _ := pr.In.Context().Value(upstreamRequestKey{}).(*http.Request)
			if stored == nil {
				// Defensive: the handler always stores a request before
				// proxying. Fail closed if that contract is violated.
				pr.Out.URL = &url.URL{Scheme: "invalid"}
				return
			}
			out := stored.Clone(pr.In.Context())
			out.RequestURI = ""
			pr.Out = out
		},
		ModifyResponse: func(resp *http.Response) error {
			// Strip upstream session cookies from every protected media
			// response.
			resp.Header.Del("Set-Cookie")
			return p.mapUpstreamErrors(resp)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				p.logger.InfoContext(r.Context(), "media request canceled before upstream response",
					slog.String("category", "client_cancelled"),
					slog.String("request_id", requestid.FromContext(r.Context())))
				return
			}
			p.logger.ErrorContext(r.Context(), "media upstream failed",
				slog.String("category", "upstream_error"),
				slog.Any("error", err),
				slog.String("request_id", requestid.FromContext(r.Context())))
			problem.Write(w, r, http.StatusBadGateway, "Music engine stream failed.")
		},
		// Stream incrementally: flush every read to the client instead of
		// waiting for a full buffer.
		FlushInterval: -1,
	}
	return p
}

// rasterImageTypes is the closed set of artwork formats the engine may
// deliver. Everything else, including vector SVG that could carry script
// content, is refused instead of relayed.
var rasterImageTypes = map[string]bool{
	"image/jpeg": true,
	"image/png":  true,
	"image/webp": true,
	"image/gif":  true,
}

// allowedStreamType reports whether the upstream content type may be relayed
// as a stream. Audio streams are prefix-checked; artwork must be one of the
// safe raster types.
func (p *mediaProxy) allowedStreamType(contentType string) bool {
	if p.streamPrefix == "audio/" {
		return strings.HasPrefix(contentType, "audio/")
	}
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return false
	}
	return rasterImageTypes[mediaType]
}

// mapUpstreamErrors turns every upstream answer that is not a verified
// successful stream into either a relayed protocol answer (206 partial
// content, the 416 range rejection with its Content-Range) or safe Problem
// Details. Upstream HTML bodies, redirects and cookies never reach the
// client, and private no-store holds on every relayed response.
func (p *mediaProxy) mapUpstreamErrors(resp *http.Response) error {
	contentType := resp.Header.Get("Content-Type")
	isJSON := strings.HasPrefix(contentType, "application/json")

	if resp.StatusCode == http.StatusTooManyRequests {
		return p.replaceWithProblem(resp, http.StatusTooManyRequests,
			"The music engine is at its transcode limit. Retry shortly.", problemHeaders{retryAfter: true})
	}

	switch {
	case resp.StatusCode == http.StatusOK && isJSON,
		resp.StatusCode >= 400 && isJSON:
		return p.mapJSONEnvelope(resp)

	case resp.StatusCode == http.StatusOK:
		if !p.allowedStreamType(contentType) {
			// Neither the expected stream content type nor a JSON failure
			// envelope: refuse to relay it as media.
			return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", problemHeaders{})
		}
		return p.relayPrivate(resp)

	case resp.StatusCode == http.StatusPartialContent:
		// A successful partial stream must prove itself: audio content and a
		// real Content-Range, or it is not media.
		if !p.allowedStreamType(contentType) || resp.Header.Get("Content-Range") == "" {
			return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", problemHeaders{})
		}
		return p.relayPrivate(resp)

	case resp.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		// The 416 answer is part of the media contract. Replace the upstream
		// body with Problem Details but keep the normative Content-Range.
		contentRange := resp.Header.Get("Content-Range")
		return p.replaceWithProblem(resp, http.StatusRequestedRangeNotSatisfiable,
			"The requested range is not satisfiable.", problemHeaders{contentRange: contentRange})

	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		// Unexpected redirects are upstream faults; the Location header and
		// redirect target stay internal.
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine request failed.", problemHeaders{})

	case resp.StatusCode == http.StatusNotFound:
		return p.replaceWithProblem(resp, http.StatusNotFound, "Catalog entry not found.", problemHeaders{})

	default:
		// Remaining upstream failures (5xx, unknown representations, HTML
		// error pages) collapse into a sanitized gateway failure.
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine request failed.", problemHeaders{})
	}
}

// mapJSONEnvelope reads the engine's failure-in-a-body pattern regardless of
// the HTTP status it arrived with.
func (p *mediaProxy) mapJSONEnvelope(resp *http.Response) error {
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", problemHeaders{})
	}

	var envelope struct {
		SubsonicResponse struct {
			Status string `json:"status"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		} `json:"subsonic-response"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	if err := decoder.Decode(&envelope); err != nil {
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", problemHeaders{})
	}
	if envelope.SubsonicResponse.Status != "failed" {
		// A successful JSON response on a media route is unexpected; refuse
		// to relay it as media.
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", problemHeaders{})
	}

	code := 0
	if envelope.SubsonicResponse.Error != nil {
		code = envelope.SubsonicResponse.Error.Code
	}
	if code == navidromeSubsonicCodeDataNotFound {
		return p.replaceWithProblem(resp, http.StatusNotFound, "Catalog entry not found.", problemHeaders{})
	}
	return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", problemHeaders{})
}

// relayPrivate marks a verified stream private and non-storable by shared
// caches before it reaches the client.
func (p *mediaProxy) relayPrivate(resp *http.Response) error {
	resp.Header.Set("Cache-Control", "private, no-store")
	resp.Header.Set("X-Content-Type-Options", "nosniff")
	return nil
}

// problemHeaders names the upstream headers a replacement may carry over.
type problemHeaders struct {
	retryAfter   bool
	contentRange string
}

// replaceWithProblem swaps an upstream response for a Problem Details
// response. Closing the original body avoids waiting for an error payload,
// and the rebuilt header set keeps upstream cookies, locations and error
// bodies away from the client.
func (p *mediaProxy) replaceWithProblem(resp *http.Response, status int, detail string, keep problemHeaders) error {
	_ = resp.Body.Close()

	requestID := ""
	if resp.Request != nil {
		requestID = requestid.FromContext(resp.Request.Context())
	}
	payload, _ := json.Marshal(problem.Problem{
		Type:      "about:blank",
		Title:     http.StatusText(status),
		Status:    status,
		Detail:    detail,
		RequestID: requestID,
	})
	header := http.Header{}
	header.Set("Content-Type", "application/problem+json")
	header.Set("Cache-Control", "no-store")
	if keep.retryAfter && resp.Header.Get("Retry-After") != "" {
		header.Set("Retry-After", resp.Header.Get("Retry-After"))
	}
	if keep.contentRange != "" {
		header.Set("Content-Range", keep.contentRange)
	}
	resp.Body = io.NopCloser(bytes.NewReader(payload))
	resp.StatusCode = status
	resp.Header = header
	resp.ContentLength = int64(len(payload))
	return nil
}

// GetTrackMedia implements GET /api/v1/media/tracks/{id}. Direct delivery
// keeps the source bytes, checksum and range support. Sources the client
// cannot play or that exceed the selected ceiling convert on demand to the
// compatible output profile under the global conversion bound.
func (h *Handler) GetTrackMedia(w http.ResponseWriter, r *http.Request, id string, params genapi.GetTrackMediaParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}

	quality, ok := resolveQuality(w, r, params.Quality)
	if !ok {
		return
	}

	kind, rawID, err := navidrome.DecodeOpaqueID(id)
	if err != nil || kind != navidrome.KindTrack {
		// Malformed and unknown identifiers fail the same way.
		problem.Write(w, r, http.StatusNotFound, "Track not found.")
		return
	}

	decision, song, ok := h.resolveDelivery(w, r, session.Username, rawID, quality, params.Accept)
	if !ok {
		return
	}

	if decision.Direct {
		upstreamReq, err := h.nav.NewStreamRequest(r.Context(), session.Username, rawID)
		if err != nil {
			h.logger.ErrorContext(r.Context(), "media request construction failed", slog.Any("error", err))
			problem.Write(w, r, http.StatusBadGateway, "Music engine stream failed.")
			return
		}
		// Forward the client's byte range; everything else on the upstream
		// request comes from validated inputs.
		if rangeHeader := r.Header.Get("Range"); rangeHeader != "" {
			upstreamReq.Header.Set("Range", rangeHeader)
		}
		h.metrics.StreamStart("audio")
		defer h.metrics.StreamEnd("audio")
		h.media.proxy.ServeHTTP(w, r.WithContext(contextWithUpstreamRequest(r.Context(), upstreamReq)))
		return
	}

	h.streamConversion(w, r, session.Username, rawID, quality, decision, song.DurationMs)
}

// streamConversion performs one converted delivery with an owned upstream
// lifecycle. The conversion request is detached from the client connection
// and bounded per track: when the listener leaves early, Tanzin keeps the
// upstream open and drains the encoder to its end (the pinned engine tees
// the encode into its cache independently of client reads, so draining lets
// the result finish into the cache), and the capacity slot only frees once
// the upstream ends or the bound cancels it. The engine's transcoding
// cancellation is the bounded fallback: closing the connection stops the
// encoder within roughly one engine output tick.
//
// Direct deliveries never enter this path, so conversion capacity can never
// block or throttle plain source streaming.
func (h *Handler) streamConversion(w http.ResponseWriter, r *http.Request, username, rawID string, quality genapi.QualityMode, decision media.Decision, trackDurationMs int) {
	// The conversion bound fails fast: a busy outcome means no upstream
	// conversion started and the request can retry shortly.
	if !h.conversions.TryAcquire() {
		h.metrics.ConversionRejected()
		w.Header().Set("Retry-After", strconv.Itoa(conversionRetryAfterSeconds))
		problem.Write(w, r, http.StatusTooManyRequests, "Conversion is at its limit. Retry shortly.")
		return
	}
	h.metrics.StreamStart("converted")
	defer h.metrics.StreamEnd("converted")
	requestID := requestid.FromContext(r.Context())
	h.logger.InfoContext(r.Context(), "media conversion started",
		slog.String("category", "conversion_started"),
		slog.String("quality", string(quality)),
		slog.String("output_format", decision.OutputFormat),
		slog.Int("output_bitrate_kbps", decision.OutputBitRateKbps),
		slog.String("request_id", requestID))

	ctx, cancel := context.WithTimeout(context.Background(), conversionLifetime(trackDurationMs))
	upstreamReq, err := h.nav.NewConvertedStreamRequest(ctx, username, rawID, decision.OutputFormat, decision.RangeCeilingKbps)
	if err != nil {
		cancel()
		h.conversions.Release()
		h.logger.ErrorContext(r.Context(), "media request construction failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine stream failed.")
		return
	}
	// Forward the client's byte range; a cold converted stream answers
	// without range support by engine design, a cached one honors ranges.
	if rangeHeader := r.Header.Get("Range"); rangeHeader != "" {
		upstreamReq.Header.Set("Range", rangeHeader)
	}

	resp, err := h.nav.DoStream(upstreamReq)
	if err != nil {
		cancel()
		h.conversions.Release()
		if errors.Is(err, context.DeadlineExceeded) {
			h.logger.InfoContext(r.Context(), "media conversion upstream bound exceeded",
				slog.String("category", "conversion_lifetime_exceeded"),
				slog.String("request_id", requestID))
		} else {
			h.logger.ErrorContext(r.Context(), "media upstream failed",
				slog.Any("error", navidrome.TransportErrorCategory(err)),
				slog.String("request_id", requestID))
		}
		problem.Write(w, r, http.StatusBadGateway, "Music engine stream failed.")
		return
	}

	// Map the engine answer into its client-facing form: problem replacements
	// (unknown track, 416, engine faults) carry no encoder work, verified
	// streams gain their private no-store form.
	if mapErr := h.media.mapUpstreamErrors(resp); mapErr != nil {
		_ = resp.Body.Close()
		cancel()
		h.conversions.Release()
		h.logger.ErrorContext(r.Context(), "media upstream response mapping failed", slog.Any("error", mapErr))
		problem.Write(w, r, http.StatusBadGateway, "Music engine stream failed.")
		return
	}

	// Relay to the listener with incremental flushing. Whether the transfer
	// completes or the listener leaves early, the remaining upstream output
	// is drained to its end (or the per-track bound cancels it) before the
	// slot frees, so the slot covers the encoder's real lifetime.
	relayErr := relayStream(w, resp)
	outcome := "client_completed"
	if relayErr != nil {
		outcome = "client_disconnected_drained"
	}
	drainBytes, drainErr := io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	cancel()
	h.conversions.Release()
	if errors.Is(drainErr, context.DeadlineExceeded) || errors.Is(drainErr, context.Canceled) {
		outcome = "drain_bounded"
	}
	logAttrs := []any{
		slog.String("category", "conversion_finished"),
		slog.String("outcome", outcome),
		slog.Int64("drained_bytes", drainBytes),
		slog.String("request_id", requestID),
	}
	if drainErr != nil && !errors.Is(drainErr, context.DeadlineExceeded) && !errors.Is(drainErr, context.Canceled) {
		logAttrs = append(logAttrs, slog.Any("drain_error", navidrome.TransportErrorCategory(drainErr)))
	}
	h.logger.InfoContext(r.Context(), "media conversion finished", logAttrs...)
}

// conversionRetryAfterSeconds is the retry hint returned when the conversion
// bound is reached. Conversions of the fixture-sized catalog finish quickly;
// the hint stays deliberately small.
const conversionRetryAfterSeconds = 2

// conversionLifetime bounds one owned upstream conversion connection: the
// track's playback length plus margin for startup and pauses, with a floor
// for tracks the engine reports without a duration and a hard ceiling so no
// connection can outlive every possible use.
func conversionLifetime(trackDurationMs int) time.Duration {
	const (
		minLifetime = 5 * time.Minute
		maxLifetime = 2 * time.Hour
		margin      = 5 * time.Minute
	)
	lifetime := minLifetime
	if trackDurationMs > 0 {
		lifetime = time.Duration(trackDurationMs)*time.Millisecond + margin
	}
	if lifetime < minLifetime {
		lifetime = minLifetime
	}
	if lifetime > maxLifetime {
		lifetime = maxLifetime
	}
	return lifetime
}

// hopByHopHeaders never cross from the upstream response to the client; Go's
// HTTP server manages their transport-level equivalents itself.
var hopByHopHeaders = []string{
	"Connection",
	"Proxy-Connection",
	"Keep-Alive",
	"Proxy-Authenticate",
	"Proxy-Authorization",
	"Te",
	"Trailer",
	"Transfer-Encoding",
	"Upgrade",
}

// relayStream writes a mapped upstream response to the client with
// incremental flushing, mirroring the media proxy's streaming behavior. It
// returns when the body is fully transferred, and with an error when the
// listener disconnects mid-transfer.
func relayStream(w http.ResponseWriter, resp *http.Response) error {
	header := w.Header()
	for name, values := range resp.Header {
		skip := false
		for _, hop := range hopByHopHeaders {
			if strings.EqualFold(name, hop) {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		for _, value := range values {
			header.Add(name, value)
		}
	}
	w.WriteHeader(resp.StatusCode)

	flusher, _ := w.(http.Flusher)
	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

// resolveQuality validates the quality mode. An absent parameter means
// Original, the device default. Unknown values fail with the same problem as
// other invalid parameters.
func resolveQuality(w http.ResponseWriter, r *http.Request, quality *genapi.QualityMode) (genapi.QualityMode, bool) {
	if quality == nil || *quality == "" {
		return genapi.Original, true
	}
	if !quality.Valid() {
		problem.Write(w, r, http.StatusBadRequest, "Unsupported quality mode.")
		return "", false
	}
	return *quality, true
}

// resolveDelivery resolves the track against the engine and computes its
// delivery plan for the requested quality and capability hint. Failures write
// the problem response themselves.
func (h *Handler) resolveDelivery(w http.ResponseWriter, r *http.Request, username, rawID string, quality genapi.QualityMode, accept *string) (media.Decision, navidrome.Song, bool) {
	accepted, known := media.ParseAccept(deref(accept))

	song, err := h.nav.TrackDetail(r.Context(), username, rawID)
	if err != nil {
		if subErr := navidrome.ParseSubsonicError(err); subErr != nil && subErr.Code == navidromeSubsonicCodeDataNotFound {
			problem.Write(w, r, http.StatusNotFound, "Track not found.")
			return media.Decision{}, navidrome.Song{}, false
		}
		h.logger.ErrorContext(r.Context(), "media track resolution failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Music engine request failed.")
		return media.Decision{}, navidrome.Song{}, false
	}

	decision := media.Decide(quality, media.Source{Format: song.Format, BitRateKbps: song.BitRateKbps}, accepted, known)
	return decision, song, true
}

// GetTrackMediaInfo implements GET /api/v1/tracks/{id}/media. It reports the
// delivery decision without starting any conversion, plus the current
// conversion capacity so clients can surface a busy state before loading a
// converted stream.
func (h *Handler) GetTrackMediaInfo(w http.ResponseWriter, r *http.Request, id genapi.OpaqueTrackId, params genapi.GetTrackMediaInfoParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}

	quality, ok := resolveQuality(w, r, params.Quality)
	if !ok {
		return
	}

	kind, rawID, err := navidrome.DecodeOpaqueID(string(id))
	if err != nil || kind != navidrome.KindTrack {
		problem.Write(w, r, http.StatusNotFound, "Track not found.")
		return
	}

	decision, song, ok := h.resolveDelivery(w, r, session.Username, rawID, quality, params.Accept)
	if !ok {
		return
	}

	response := genapi.MediaDelivery{
		TrackId:           id,
		Quality:           quality,
		SourceFormat:      song.Format,
		ConversionsActive: h.conversions.Active(),
		ConversionsLimit:  h.conversions.Limit(),
		Delivery:          genapi.MediaDeliveryDeliveryConverted,
		RangeSupport:      genapi.Cached,
	}
	if song.BitRateKbps > 0 {
		bitRate := song.BitRateKbps
		response.SourceBitRateKbps = &bitRate
	}
	if decision.Direct {
		response.Delivery = genapi.MediaDeliveryDeliveryDirect
		response.RangeSupport = genapi.Full
	} else {
		outputFormat := decision.OutputFormat
		outputBitRate := decision.OutputBitRateKbps
		reason := genapi.MediaDeliveryReason(decision.Reason)
		response.OutputFormat = &outputFormat
		response.OutputBitRateKbps = &outputBitRate
		response.Reason = &reason
	}
	writeJSON(w, http.StatusOK, response)
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
