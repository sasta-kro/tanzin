package observe

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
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
	if strings.TrimSpace(opts.Endpoint) == "" {
		// Still install the W3C propagator: incoming trace context is
		// propagated in logs and upstream requests even without export.
		otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
			propagation.TraceContext{},
			propagation.Baggage{},
		))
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
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{},
		propagation.Baggage{},
	))
	return provider.Shutdown, nil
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

// TraceTransport wraps an upstream transport so requests to the music engine
// join the current trace and carry propagated context downstream.
func TraceTransport(base http.RoundTripper) http.RoundTripper {
	return otelhttp.NewTransport(base)
}

// RecordRouteOnSpan renames the current server span to the matched route
// template so trace queries aggregate by route, not by raw path, keeping
// URL identifiers out of telemetry.
func RecordRouteOnSpan(ctx context.Context, method, route string) {
	span := trace.SpanFromContext(ctx)
	if span.IsRecording() {
		span.SetName(fmt.Sprintf("%s %s", method, RouteLabel(route)))
	}
}
