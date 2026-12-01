// Package observe owns the service's private observability surface: the
// Prometheus registry scraped by the monitoring network, and the OpenTelemetry
// trace provider with W3C propagation. Every metric uses bounded label sets:
// route templates, HTTP method, status class, closed enums for playback
// categories and quality modes. Identifiers, search text, URL queries, track
// names and listener identities never become labels.
package observe

import (
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Metrics is the process-wide metric set. All methods tolerate a nil receiver
// so handlers and middleware can record unconditionally in tests.
type Metrics struct {
	registry *prometheus.Registry

	httpRequests *prometheus.CounterVec
	httpDuration *prometheus.HistogramVec

	streamsActive           *prometheus.GaugeVec
	conversionsRejected     prometheus.Counter
	playbackReports         *prometheus.CounterVec
	playbackStartup         *prometheus.HistogramVec
	playbackStalls          *prometheus.CounterVec
	playbackStallSeconds    *prometheus.HistogramVec
	playbackErrors          *prometheus.CounterVec
	loginOutcomes           *prometheus.CounterVec
	dependencyUp            *prometheus.GaugeVec
	buildInfo               *prometheus.GaugeVec
	conversionActiveGauge   prometheus.GaugeFunc
	conversionCapacityGauge prometheus.GaugeFunc
}

// httpDurationBuckets spans plain API reads (sub-second) and long-lived
// streaming responses (minutes), so one histogram serves both without
// collapsing either into a single overflowing bucket.
var httpDurationBuckets = []float64{
	0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800,
}

// startupBuckets bound the click-to-audible measurement range the product
// cares about: 50 ms to 8 s.
var startupBuckets = []float64{0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8}

// stallBuckets bound one buffering episode: 100 ms to 30 s.
var stallBuckets = []float64{0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30}

const (
	// maxRouteLabel bounds the route label. Matched chi route templates are
	// short by construction; anything longer is collapsed so a routing bug
	// cannot fan out label cardinality.
	maxRouteLabel = 64
	unmatched     = "unmatched"
)

// NewMetrics builds the registry. Process and Go runtime collectors are
// registered alongside the domain metrics for capacity diagnosis.
func NewMetrics() *Metrics {
	m := &Metrics{
		registry: prometheus.NewRegistry(),
		httpRequests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "tanzin_http_requests_total",
			Help: "HTTP requests handled, by matched route template, method and status class.",
		}, []string{"route", "method", "status"}),
		httpDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "tanzin_http_request_duration_seconds",
			Help:    "HTTP request duration by matched route template. Streaming routes include the whole body transfer.",
			Buckets: httpDurationBuckets,
		}, []string{"route", "method"}),
		streamsActive: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Name: "tanzin_streams_active",
			Help: "In-flight media streams relayed to clients, by bounded delivery kind.",
		}, []string{"kind"}),
		conversionsRejected: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "tanzin_conversions_rejected_total",
			Help: "Conversion requests refused because the global conversion bound was reached.",
		}),
		playbackReports: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "tanzin_telemetry_reports_total",
			Help: "Browser playback telemetry reports accepted or rejected.",
		}, []string{"outcome"}),
		playbackStartup: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "tanzin_playback_startup_seconds",
			Help:    "Browser-reported play action to audible playback, by quality mode and delivery kind.",
			Buckets: startupBuckets,
		}, []string{"quality", "delivery"}),
		playbackStalls: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "tanzin_playback_stalls_total",
			Help: "Browser-reported buffering stalls by quality mode.",
		}, []string{"quality"}),
		playbackStallSeconds: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "tanzin_playback_stall_seconds",
			Help:    "Duration of browser-reported buffering stalls by quality mode.",
			Buckets: stallBuckets,
		}, []string{"quality"}),
		playbackErrors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "tanzin_playback_errors_total",
			Help: "Browser-reported playback failures by bounded error category and quality mode.",
		}, []string{"category", "quality"}),
		loginOutcomes: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "tanzin_logins_total",
			Help: "Login attempts by bounded outcome.",
		}, []string{"outcome"}),
		dependencyUp: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Name: "tanzin_dependency_up",
			Help: "Whether a playback dependency currently answers, probed by the background health collector.",
		}, []string{"dependency"}),
		buildInfo: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Name: "tanzin_build_info",
			Help: "Build identity of the running API. The value is always 1; the version label identifies the release.",
		}, []string{"version"}),
	}

	m.registry.MustRegister(
		m.httpRequests,
		m.httpDuration,
		m.streamsActive,
		m.conversionsRejected,
		m.playbackReports,
		m.playbackStartup,
		m.playbackStalls,
		m.playbackStallSeconds,
		m.playbackErrors,
		m.loginOutcomes,
		m.dependencyUp,
		m.buildInfo,
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)
	return m
}

// SetBuildInfo records the running release identity exactly once.
func (m *Metrics) SetBuildInfo(version string) {
	if m == nil {
		return
	}
	m.buildInfo.WithLabelValues(version).Set(1)
}

// Handler serves the registry in the Prometheus text exposition format. The
// endpoint is private by network design: the public ingress routes only
// /api/v1 and the web app, so /metrics is reachable solely from the internal
// networks the monitoring stack shares with the API.
func (m *Metrics) Handler() http.Handler {
	if m == nil {
		return http.NotFoundHandler()
	}
	return promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{})
}

// UnmatchedRoute is the fixed telemetry label for any request that did not
// match a declared route template. A raw unmatched path can carry session
// or invitation identifiers, so it must never become a metric label or a
// span attribute, unlike the local request log which keeps the bounded raw
// path for diagnosis.
const UnmatchedRoute = unmatched

// RouteLabel bounds a route label value. Matched route templates pass
// through; anything missing, overlong or suspicious collapses to a fixed
// value. Callers pass UnmatchedRoute themselves when no route matched, so
// raw paths never reach telemetry even under the length bound.
func RouteLabel(route string) string {
	if route == "" || len(route) > maxRouteLabel {
		return unmatched
	}
	return route
}

// ObserveRequest records one handled request. The route and method labels
// are bounded here as well as at the middleware boundary, so no caller can
// introduce unbounded cardinality.
func (m *Metrics) ObserveRequest(route, method string, status int, duration time.Duration) {
	if m == nil {
		return
	}
	route = RouteLabel(route)
	method = BoundMethod(method)
	m.httpRequests.WithLabelValues(route, method, statusClass(status)).Inc()
	m.httpDuration.WithLabelValues(route, method).Observe(duration.Seconds())
}

func statusClass(status int) string {
	switch {
	case status < 200 || status >= 600:
		return "other"
	case status < 300:
		return "2xx"
	case status < 400:
		return "3xx"
	case status < 500:
		return "4xx"
	default:
		return "5xx"
	}
}

// StreamStart and StreamEnd track in-flight media streams. kind is one of the
// bounded delivery kinds ("audio", "artwork", "converted").
func (m *Metrics) StreamStart(kind string) {
	if m == nil {
		return
	}
	m.streamsActive.WithLabelValues(kind).Inc()
}

func (m *Metrics) StreamEnd(kind string) {
	if m == nil {
		return
	}
	m.streamsActive.WithLabelValues(kind).Dec()
}

// ConversionRejected counts a conversion refused at the global bound.
func (m *Metrics) ConversionRejected() {
	if m == nil {
		return
	}
	m.conversionsRejected.Inc()
}

// RegisterConversionGauges exposes the live conversion bound state.
func (m *Metrics) RegisterConversionGauges(active func() float64, limit func() float64) {
	if m == nil {
		return
	}
	m.conversionActiveGauge = prometheus.NewGaugeFunc(prometheus.GaugeOpts{
		Name: "tanzin_conversions_active",
		Help: "Live upstream conversions currently owned by the API.",
	}, active)
	m.conversionCapacityGauge = prometheus.NewGaugeFunc(prometheus.GaugeOpts{
		Name: "tanzin_conversions_limit",
		Help: "Configured global conversion bound.",
	}, limit)
	m.registry.MustRegister(m.conversionActiveGauge, m.conversionCapacityGauge)
}

// PoolStats is the pool snapshot the metric collector reads.
type PoolStats struct {
	Total     int
	Idle      int
	Acquiring int
	Max       int
}

// RegisterDBPool records pool gauges from a callback so the scrape reflects
// live pool state without coupling this package to the driver.
func (m *Metrics) RegisterDBPool(stats func() PoolStats) {
	if m == nil {
		return
	}
	m.registry.MustRegister(
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: "tanzin_db_pool_connections",
			Help: "Open PostgreSQL pool connections.",
		}, func() float64 { return float64(stats().Total) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: "tanzin_db_pool_idle_connections",
			Help: "Idle PostgreSQL pool connections.",
		}, func() float64 { return float64(stats().Idle) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: "tanzin_db_pool_acquiring_connections",
			Help: "Acquire operations currently waiting for a PostgreSQL pool connection.",
		}, func() float64 { return float64(stats().Acquiring) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: "tanzin_db_pool_max_connections",
			Help: "Configured PostgreSQL pool maximum.",
		}, func() float64 { return float64(stats().Max) }),
	)
}

// SetDependencyUp records a background health probe result.
func (m *Metrics) SetDependencyUp(dependency string, up bool) {
	if m == nil {
		return
	}
	value := 0.0
	if up {
		value = 1
	}
	m.dependencyUp.WithLabelValues(dependency).Set(value)
}

// AddLoginOutcome records one bounded login outcome: ok, rejected, error or
// rate_limited.
func (m *Metrics) AddLoginOutcome(outcome string) {
	if m == nil {
		return
	}
	m.loginOutcomes.WithLabelValues(outcome).Inc()
}

// TelemetryOutcome values for playback report ingestion.
const (
	TelemetryAccepted = "accepted"
	TelemetryRejected = "rejected"
)

// AddTelemetryReport counts one accepted or rejected browser telemetry report.
func (m *Metrics) AddTelemetryReport(outcome string) {
	if m == nil {
		return
	}
	m.playbackReports.WithLabelValues(outcome).Inc()
}

// ObservePlaybackStartup records one browser-reported startup measurement.
func (m *Metrics) ObservePlaybackStartup(quality, delivery string, seconds float64) {
	if m == nil {
		return
	}
	m.playbackStartup.WithLabelValues(quality, delivery).Observe(seconds)
}

// AddPlaybackStalls records browser-reported buffering stalls.
func (m *Metrics) AddPlaybackStalls(quality string, count float64) {
	if m == nil {
		return
	}
	m.playbackStalls.WithLabelValues(quality).Add(count)
}

// ObservePlaybackStall records one browser-reported stall duration.
func (m *Metrics) ObservePlaybackStall(quality string, seconds float64) {
	if m == nil {
		return
	}
	m.playbackStallSeconds.WithLabelValues(quality).Observe(seconds)
}

// AddPlaybackError records browser-reported playback failures by bounded
// category.
func (m *Metrics) AddPlaybackError(category, quality string, count float64) {
	if m == nil {
		return
	}
	m.playbackErrors.WithLabelValues(category, quality).Add(count)
}
