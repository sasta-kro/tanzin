package httpx

import (
	"context"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"tanzin/api/internal/requestid"
)

type clientAddrKey struct{}

// ClientAddrFromContext returns the client address resolved by the shared
// middleware through the trusted proxy rules.
func ClientAddrFromContext(ctx context.Context) string {
	if addr, ok := ctx.Value(clientAddrKey{}).(string); ok {
		return addr
	}
	return ""
}

// statusWriter records the response status and body size for request logging.
type statusWriter struct {
	http.ResponseWriter
	status   int
	bytes    int64
	writeErr atomic.Pointer[error]
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(b)
	w.bytes += int64(n)
	if err != nil {
		w.writeErr.Store(&err)
	}
	return n, err
}

// Flush forwards flushes so streaming responses stay incremental through the
// logging wrapper.
func (w *statusWriter) Flush() {
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer, which the
// streaming media proxy uses to flush while the upstream is still sending.
func (w *statusWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

// Middleware bundles the shared cross-cutting middleware.
type Middleware struct {
	Logger            *slog.Logger
	TrustedProxyCIDRs []netip.Prefix
}

// Wrap installs the request identifier, security headers, trusted-proxy
// client address resolution and structured request logging. Query strings are
// deliberately not logged.
func (m *Middleware) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()

		id := requestid.New()
		r = r.WithContext(requestid.WithContext(r.Context(), id))
		w.Header().Set("X-Request-Id", id)

		w.Header().Set("X-Content-Type-Options", "nosniff")

		sw := &statusWriter{ResponseWriter: w}
		clientAddr := m.ClientAddr(r)
		r = r.WithContext(context.WithValue(r.Context(), clientAddrKey{}, clientAddr))
		defer func() {
			logFields := []any{
				"msg", "request",
				"request_id", id,
				"method", r.Method,
				"path", r.URL.Path,
				"status", sw.status,
				"bytes", sw.bytes,
				"duration_ms", time.Since(start).Milliseconds(),
				"client_addr", clientAddr,
			}
			if pattern := routePattern(r); pattern != "" {
				logFields = append(logFields, "route", pattern)
			}
			if writeErr := sw.writeErr.Load(); writeErr != nil {
				// A body write failure with an already-sent status means the
				// consumer disconnected mid-response, e.g. playback stopped.
				logFields = append(logFields, "error_category", "client_disconnected")
			}
			level := slog.LevelInfo
			if sw.status >= http.StatusInternalServerError {
				level = slog.LevelError
			}
			m.Logger.Log(r.Context(), level, "request handled", logFields...)
		}()
		next.ServeHTTP(sw, r)
	})
}

// ClientAddr returns the client address. Forwarded headers are trusted only
// when the direct connection originates from a configured proxy network; the
// ingress overwrites X-Forwarded-For, so the first entry is the real client.
func (m *Middleware) ClientAddr(r *http.Request) string {
	remote := netip.MustParseAddrPort(r.RemoteAddr).Addr()
	for _, prefix := range m.TrustedProxyCIDRs {
		if prefix.Contains(remote) {
			if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
				first, _, _ := strings.Cut(forwarded, ",")
				first = strings.TrimSpace(first)
				if first != "" {
					return first
				}
			}
		}
	}
	return remote.String()
}

// routePattern is extracted through an interface so the chi router's
// RoutePattern stays optional here.
func routePattern(r *http.Request) string {
	type patternProvider interface{ RoutePattern() string }
	if chiCtx, ok := r.Context().(patternProvider); ok {
		return chiCtx.RoutePattern()
	}
	return ""
}
