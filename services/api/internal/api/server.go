package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	genapi "tanzin/api/gen/api"
	"tanzin/api/gen/db"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/config"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/problem"
	"tanzin/api/internal/ratelimit"
)

// SessionStore is the persistence boundary for accounts and sessions.
type SessionStore interface {
	GetUserByNavidromeUsername(ctx context.Context, username string) (db.User, error)
	CreateSession(ctx context.Context, userID string) (string, error)
	Resolve(ctx context.Context, token string) (auth.Session, error)
	Revoke(ctx context.Context, sessionID string) error
	Sweep(ctx context.Context)
	// TTL exposes the configured session lifetime for cookie issuance.
	TTL() time.Duration
}

// Handler implements the generated Tanzin API ServerInterface.
type Handler struct {
	cfg     config.Config
	store   SessionStore
	nav     *navidrome.Client
	checker CredentialChecker
	db      ReadinessChecker
	limiter *ratelimit.Limiter
	media   *mediaProxy
	logger  *slog.Logger
}

// CredentialChecker is the login-time credential verification boundary. It is
// an interface so failure mapping is testable without the music engine.
type CredentialChecker interface {
	CheckCredentials(ctx context.Context, username, password string) (bool, error)
}

// ReadinessChecker abstracts the PostgreSQL pool health probe.
type ReadinessChecker interface {
	Ping(ctx context.Context) error
}

func NewHandler(cfg config.Config, store SessionStore, checker CredentialChecker, nav *navidrome.Client, db ReadinessChecker, logger *slog.Logger) *Handler {
	return &Handler{
		cfg:     cfg,
		store:   store,
		nav:     nav,
		checker: checker,
		db:      db,
		limiter: ratelimit.New(cfg.LoginRateLimitPerMinute, time.Minute),
		media:   newMediaProxy(nav, cfg, logger),
		logger:  logger,
	}
}

func (h *Handler) pingDatabase(ctx context.Context) error {
	return h.db.Ping(ctx)
}

func (h *Handler) pingNavidrome(ctx context.Context) error {
	return h.nav.PingHealth(ctx)
}

// NewRouter assembles the public service. Health endpoints are private: the
// published Nginx entry point routes only /api/v1.
func NewRouter(h *Handler, mw *httpx.Middleware) http.Handler {
	root := http.NewServeMux()
	root.HandleFunc("/healthz", handleHealthz)
	root.HandleFunc("/readyz", handleReadyz(h))
	root.Handle("/", mw.Wrap(genapi.HandlerWithOptions(h, genapi.ChiServerOptions{
		// Generated request validation failures (missing or malformed
		// parameters) become Problem Details instead of plain-text errors.
		ErrorHandlerFunc: handleValidationError,
	})))
	return root
}

// handleValidationError renders generated parameter binding failures as
// Problem Details. The messages come from local binding logic only and are
// bounded before being echoed.
func handleValidationError(w http.ResponseWriter, r *http.Request, err error) {
	detail := err.Error()
	if len(detail) > maxValidationDetailLen {
		detail = detail[:maxValidationDetailLen]
	}
	problem.Write(w, r, http.StatusBadRequest, detail)
}

const maxValidationDetailLen = 200

func handleHealthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

// handleReadyz reports whether the service can serve core requests. It fails
// when PostgreSQL or the music engine are unreachable; observability outages
// never affect it because they are not playback dependencies.
func handleReadyz(h *Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		checks := map[string]string{}
		ok := true

		if err := h.pingDatabase(ctx); err != nil {
			checks["postgres"] = "unavailable"
			ok = false
		} else {
			checks["postgres"] = "ok"
		}
		if err := h.pingNavidrome(ctx); err != nil {
			checks["navidrome"] = "unavailable"
			ok = false
		} else {
			checks["navidrome"] = "ok"
		}

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		status := http.StatusOK
		if !ok {
			status = http.StatusServiceUnavailable
		}
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": checks})
	}
}
