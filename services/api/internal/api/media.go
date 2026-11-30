package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/config"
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

// mapUpstreamErrors converts the Subsonic failure-in-a-200-body pattern into
// proper problem responses. Successful streams are untouched.
func (p *mediaProxy) mapUpstreamErrors(resp *http.Response) error {
	if resp.StatusCode == http.StatusTooManyRequests {
		return p.replaceWithProblem(resp, http.StatusTooManyRequests,
			"The music engine is at its transcode limit. Retry shortly.", true)
	}
	if !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/json") {
		if resp.StatusCode == http.StatusOK && !strings.HasPrefix(resp.Header.Get("Content-Type"), p.streamPrefix) {
			// Neither the expected stream content type nor a JSON failure
			// envelope: refuse to relay it as media. Non-200 non-JSON
			// responses are upstream protocol answers, such as the 416 range
			// rejection, and pass through with their status intact.
			return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", false)
		}
		// A real stream or upstream range answer: mark it private and
		// non-storable by shared caches before it reaches the client.
		resp.Header.Set("Cache-Control", "private, no-store")
		resp.Header.Set("X-Content-Type-Options", "nosniff")
		return nil
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", false)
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
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", false)
	}
	if envelope.SubsonicResponse.Status != "failed" {
		// A successful JSON response on the media route is unexpected; refuse
		// to relay it as audio.
		return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", false)
	}

	code := 0
	if envelope.SubsonicResponse.Error != nil {
		code = envelope.SubsonicResponse.Error.Code
	}
	if code == navidromeSubsonicCodeDataNotFound {
		return p.replaceWithProblem(resp, http.StatusNotFound, "Track not found.", false)
	}
	return p.replaceWithProblem(resp, http.StatusBadGateway, "Music engine stream failed.", false)
}

// replaceWithProblem swaps an upstream error response for a Problem Details
// response. Closing the original body avoids waiting for an error payload.
func (p *mediaProxy) replaceWithProblem(resp *http.Response, status int, detail string, keepRetryAfter bool) error {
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
	if keepRetryAfter && resp.Header.Get("Retry-After") != "" {
		header.Set("Retry-After", resp.Header.Get("Retry-After"))
	}
	resp.Body = io.NopCloser(bytes.NewReader(payload))
	resp.StatusCode = status
	resp.Header = header
	resp.ContentLength = int64(len(payload))
	return nil
}

// GetTrackMedia implements GET /api/v1/media/tracks/{id} in Original mode.
func (h *Handler) GetTrackMedia(w http.ResponseWriter, r *http.Request, id string, params genapi.GetTrackMediaParams) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}

	if params.Quality != nil && *params.Quality != genapi.Original {
		problem.Write(w, r, http.StatusBadRequest, "Unsupported quality mode.")
		return
	}

	kind, rawID, err := navidrome.DecodeOpaqueID(id)
	if err != nil || kind != navidrome.KindTrack {
		// Malformed and unknown identifiers fail the same way.
		problem.Write(w, r, http.StatusNotFound, "Track not found.")
		return
	}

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

	h.media.proxy.ServeHTTP(w, r.WithContext(contextWithUpstreamRequest(r.Context(), upstreamReq)))
}
