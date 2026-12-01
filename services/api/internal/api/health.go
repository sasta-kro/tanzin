package api

import (
	"context"
	"log/slog"
	"time"

	"tanzin/api/internal/observe"
)

// probeInterval keeps the dependency gauges fresh between Prometheus scrapes
// without coupling scrape latency to dependency health.
const probeInterval = 15 * time.Second

// DependencyHealth probes the playback dependencies in the background and
// records the outcome on the dependency gauge. Readiness stays the on-demand
// signal; the gauge gives alerting a history of dependency reachability.
type DependencyHealth struct {
	logger *slog.Logger
}

func NewDependencyHealth(logger *slog.Logger) *DependencyHealth {
	return &DependencyHealth{logger: logger}
}

// prober is the single-probe boundary the monitor loop drives. It matches the
// readiness handler's dependency checks.
type prober func(context.Context) error

// Monitor probes PostgreSQL and the music engine until ctx ends. Failures
// log at warn level with bounded fields: no URLs or credentials.
func (h *DependencyHealth) Monitor(ctx context.Context, db prober, nav prober, metrics *observe.Metrics) {
	h.probe(ctx, db, nav, metrics)
	ticker := time.NewTicker(probeInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			h.probe(ctx, db, nav, metrics)
		}
	}
}

func (h *DependencyHealth) probe(ctx context.Context, db prober, nav prober, metrics *observe.Metrics) {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	if err := db(probeCtx); err != nil {
		metrics.SetDependencyUp("postgres", false)
		h.logger.Warn("dependency probe failed", slog.String("dependency", "postgres"))
	} else {
		metrics.SetDependencyUp("postgres", true)
	}
	if err := nav(probeCtx); err != nil {
		metrics.SetDependencyUp("navidrome", false)
		h.logger.Warn("dependency probe failed", slog.String("dependency", "navidrome"))
	} else {
		metrics.SetDependencyUp("navidrome", true)
	}
}
