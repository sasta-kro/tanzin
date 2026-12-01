package observe

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	sdkresource "go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.34.0"
	"go.opentelemetry.io/otel/trace"
)

// TracingOptions configures the trace provider. An empty Endpoint leaves
// tracing disabled: instrumentation stays in place but spans are never
// recorded or exported, so an observability outage cannot affect playback.
type TracingOptions struct {
	// Endpoint is the OTLP over HTTP collector address, e.g. "http://jaeger:4318".
	Endpoint string
	// Insecure selects plaintext OTLP. The default of true matches the
	// private compose network; HTTPS endpoints parse their scheme and stay
	// encrypted regardless.
	Insecure       bool
	SampleRatio    float64
	ServiceName    string
	ServiceVersion string
}

// InitTracing installs the global trace provider and W3C propagator. It
// returns a shutdown function the caller must invoke on graceful exit, and a
// nil provider state when no endpoint is configured.
func InitTracing(ctx context.Context, opts TracingOptions) (func(context.Context) error, error) {
	noop := func(context.Context) error { return nil }
	// The W3C propagator is installed unconditionally: incoming trace context
	// is propagated in logs and upstream requests even without export.
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{},
		propagation.Baggage{},
	))
	if strings.TrimSpace(opts.Endpoint) == "" {
		return noop, nil
	}

	endpoint, insecure, err := parseOTLPEndpoint(opts.Endpoint, opts.Insecure)
	if err != nil {
		return noop, err
	}
	exporterOptions := []otlptracehttp.Option{
		otlptracehttp.WithEndpoint(endpoint),
	}
	if insecure {
		exporterOptions = append(exporterOptions, otlptracehttp.WithInsecure())
	}
	exporter, err := otlptracehttp.New(ctx, exporterOptions...)
	if err != nil {
		return noop, fmt.Errorf("otel exporter: %w", err)
	}

	serviceName := opts.ServiceName
	if serviceName == "" {
		serviceName = "tanzin-api"
	}
	// The service attributes are merged schema-less on purpose: the SDK's
	// default resource carries the semconv schema URL of the SDK version,
	// and resource.Merge refuses to combine two DIFFERENT schema URLs. A
	// pinned SchemaURL here would crash startup on the next SDK bump whose
	// default schema moves (it did with semconv 1.34.0 against sdk 1.47's
	// 1.43.0 default). Schema-less attributes merge cleanly and keep the
	// default resource's schema.
	resource, err := sdkresource.Merge(
		sdkresource.Default(),
		sdkresource.NewSchemaless(
			semconv.ServiceName(serviceName),
			semconv.ServiceVersion(opts.ServiceVersion),
		),
	)
	if err != nil {
		return noop, fmt.Errorf("otel resource: %w", err)
	}

	provider := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exporter),
		sdktrace.WithResource(resource),
		// ParentBased keeps externally sampled traces sampled, so a request
		// arriving with a sampled traceparent is followed end to end.
		sdktrace.WithSampler(sdktrace.ParentBased(sdktrace.TraceIDRatioBased(opts.SampleRatio))),
	)
	otel.SetTracerProvider(provider)
	return provider.Shutdown, nil
}

// serverTracerName and upstreamTracerName name the two tracer scopes. All
// spans they create carry only explicitly allow-listed attributes: raw URLs,
// query strings, URL identifiers and upstream credentials must never reach
// an exporter.
const (
	serverTracerName   = "tanzin-api/server"
	upstreamTracerName = "tanzin-api/upstream"
)

// BoundMethod collapses an HTTP method to a fixed label set. Arbitrary
// method verbs from a hostile client must not become metric or span label
// values.
func BoundMethod(method string) string {
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut,
		http.MethodPatch, http.MethodDelete, http.MethodOptions,
		http.MethodTrace, http.MethodConnect:
		return strings.ToUpper(strings.TrimSpace(method))
	default:
		return "other"
	}
}

// TracingMiddleware wraps the whole handler with W3C trace context
// extraction and a server span. The span is created with a bounded method
// attribute only; the matched route template is attached after the handler
// runs through RecordRouteOnSpan. Raw request targets and query strings,
// which can carry session and invitation identifiers, are deliberately
// never attached. With tracing disabled the global tracer is a no-op, so
// this middleware is unconditionally cheap.
func TracingMiddleware(next http.Handler) http.Handler {
	tracer := otel.Tracer(serverTracerName)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := otel.GetTextMapPropagator().Extract(r.Context(), propagation.HeaderCarrier(r.Header))
		ctx, span := tracer.Start(ctx, "request",
			trace.WithAttributes(semconv.HTTPRequestMethodKey.String(BoundMethod(r.Method))))
		defer span.End()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// upstreamURLScrubber removes URLs from error text before the text reaches
// a span event: upstream transport errors embed the full request URL, and
// engine requests carry their credentials in the query string.
var upstreamURLScrubber = regexp.MustCompile(`https?://\S+`)

// TraceTransport wraps an upstream transport so requests to the music engine
// join the current trace and carry propagated context downstream. The client
// span records only the bounded method and the URL path template: engine
// endpoints place authentication material in the query string, so the full
// URL, its query and raw transport error text are never recorded. Error
// events keep their text with URLs collapsed to a fixed placeholder.
func TraceTransport(base http.RoundTripper) http.RoundTripper {
	tracer := otel.Tracer(upstreamTracerName)
	return roundTripperFunc(func(r *http.Request) (*http.Response, error) {
		ctx, span := tracer.Start(r.Context(), fmt.Sprintf("%s %s", BoundMethod(r.Method), r.URL.Path),
			trace.WithSpanKind(trace.SpanKindClient),
			trace.WithAttributes(
				semconv.HTTPRequestMethodKey.String(BoundMethod(r.Method)),
				// Path only, by construction without the query. Engine paths
				// are fixed endpoint names and carry no identifiers.
				attribute.String("url.path", r.URL.Path),
			))
		defer span.End()
		otel.GetTextMapPropagator().Inject(ctx, propagation.HeaderCarrier(r.Header))
		resp, err := base.RoundTrip(r.WithContext(ctx))
		if err != nil {
			message := upstreamURLScrubber.ReplaceAllString(err.Error(), "[url]")
			span.RecordError(sanitizedUpstreamError{message})
			span.SetAttributes(semconv.HTTPResponseStatusCode(0))
			return nil, err
		}
		span.SetAttributes(semconv.HTTPResponseStatusCode(resp.StatusCode))
		return resp, nil
	})
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type sanitizedUpstreamError struct{ message string }

func (e sanitizedUpstreamError) Error() string { return e.message }

// RecordRouteOnSpan renames the current server span to the matched route
// template and records the same bounded template as the span path so trace
// queries aggregate by route, not by raw path, keeping URL identifiers out
// of telemetry.
func RecordRouteOnSpan(ctx context.Context, method, route string) {
	span := trace.SpanFromContext(ctx)
	if span.IsRecording() {
		route = RouteLabel(route)
		span.SetName(fmt.Sprintf("%s %s", BoundMethod(method), route))
		span.SetAttributes(semconv.HTTPRoute(route))
	}
}

// parseOTLPEndpoint accepts either "host:port" or a URL with a scheme. The
// scheme decides transport security: HTTPS stays encrypted, HTTP is
// plaintext by definition, and a bare host:port follows the Insecure flag.
func parseOTLPEndpoint(raw string, insecure bool) (string, bool, error) {
	if strings.Contains(raw, "://") {
		parsed, err := url.Parse(raw)
		if err != nil {
			return "", false, fmt.Errorf("otel endpoint: %w", err)
		}
		if parsed.Host == "" {
			return "", false, fmt.Errorf("otel endpoint %q has no host", raw)
		}
		if parsed.Scheme == "https" {
			return parsed.Host, false, nil
		}
		return parsed.Host, true, nil
	}
	return raw, insecure, nil
}
