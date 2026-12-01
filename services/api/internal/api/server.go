package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	genapi "tanzin/api/gen/api"
	"tanzin/api/gen/db"
	"tanzin/api/internal/accounts"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/config"
	"tanzin/api/internal/history"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/media"
	"tanzin/api/internal/navidrome"
	"tanzin/api/internal/observe"
	"tanzin/api/internal/playlistmeta"
	"tanzin/api/internal/problem"
	"tanzin/api/internal/ratelimit"
)

// SessionStore is the persistence boundary for accounts and sessions. Session
// creation is guarded: the caller passes the account state it observed before
// its credential check so a racing disablement or credential rotation cannot
// issue a session.
type SessionStore interface {
	GetUserByNavidromeUsername(ctx context.Context, username string) (db.User, error)
	CreateSessionForState(ctx context.Context, userID string, credentialEpoch int64) (string, error)
	Resolve(ctx context.Context, token string) (auth.Session, error)
	Revoke(ctx context.Context, sessionID string) error
	ListSessionsForUser(ctx context.Context, userID string) ([]auth.SessionEntry, error)
	RevokeSessionForUser(ctx context.Context, sessionID, userID string) (bool, error)
	Sweep(ctx context.Context)
	// TTL exposes the configured session lifetime for cookie issuance.
	TTL() time.Duration
}

// AccountStore is the persistence boundary for the account lifecycle and
// invitations implemented by the accounts package.
type AccountStore interface {
	Account(ctx context.Context, id string) (accounts.Account, error)
	Accounts(ctx context.Context) ([]accounts.Account, error)
	CreateAccount(ctx context.Context, username, displayName string) (accounts.Account, error)
	Disable(ctx context.Context, id string) (accounts.Account, error)
	Enable(ctx context.Context, id string) (accounts.Account, error)
	RotateCredential(ctx context.Context, id string) (accounts.Account, error)
	IssueInvitation(ctx context.Context, accountID, createdBy string, ttl time.Duration) (accounts.Issued, error)
	Invitations(ctx context.Context) ([]accounts.Invitation, error)
	RevokeInvitation(ctx context.Context, id string) error
	// PeekInvitation resolves the invited username and the credential epoch
	// the following engine check is pinned to.
	PeekInvitation(ctx context.Context, tokenHash string) (username string, credentialEpoch int64, err error)
	// Redeem consumes the invitation under locks, refusing when the account
	// state or the pinned credential epoch moved after the check.
	Redeem(ctx context.Context, tokenHash string, checkedCredentialEpoch int64) (accounts.Account, error)
}

// HistoryStore is the persistence boundary for Tanzin-owned listening
// history, implemented by the history package on PostgreSQL.
type HistoryStore interface {
	Record(ctx context.Context, userID string, in history.RecordInput) (history.Event, bool, error)
	List(ctx context.Context, userID string, limit, offset int) ([]history.Event, error)
}

// PlaylistMetaStore is the persistence boundary for per-account playlist
// organization metadata (parent assignments and tags), implemented by the
// playlistmeta package on PostgreSQL.
type PlaylistMetaStore interface {
	SetOrganization(ctx context.Context, userID, playlistID string, parentID *string, tags []playlistmeta.Tag) error
	Metadata(ctx context.Context, userID string) (map[string]playlistmeta.Meta, error)
	Delete(ctx context.Context, userID, playlistID string) error
}

// Handler implements the generated Tanzin API ServerInterface.
type Handler struct {
	cfg     config.Config
	store   SessionStore
	admin   AccountStore
	nav     *navidrome.Client
	checker CredentialChecker
	db      ReadinessChecker
	limiter *ratelimit.Limiter
	// redeemLimiter bounds invitation redemption attempts and inviteLimiter
	// bounds invitation issuance, both per client address.
	redeemLimiter *ratelimit.Limiter
	inviteLimiter *ratelimit.Limiter
	media         *mediaProxy
	artwork       *mediaProxy
	history       HistoryStore
	// meta stores the per-account playlist organization (parents and tags)
	// in Tanzin PostgreSQL.
	meta PlaylistMetaStore
	// conversions bounds live on-demand audio conversions globally. The
	// pinned engine enforces no concurrency limit of its own.
	conversions *media.ConversionLimiter
	// playlistEdits serializes playlist mutations per playlist so the
	// revision check and the mutation it guards cannot interleave.
	playlistEdits *playlistEditLocks
	// metrics receives service, stream and browser telemetry signals. A nil
	// value disables recording, which unit tests rely on.
	metrics *observe.Metrics
	// telemetryLimiter bounds browser playback telemetry reports per client
	// address so a misbehaving tab cannot inflate metrics.
	telemetryLimiter *ratelimit.Limiter
	logger           *slog.Logger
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

func NewHandler(cfg config.Config, store SessionStore, admin AccountStore, checker CredentialChecker, nav *navidrome.Client, db ReadinessChecker, historyStore HistoryStore, metaStore PlaylistMetaStore, metrics *observe.Metrics, logger *slog.Logger) *Handler {
	conversions := media.NewConversionLimiter(cfg.MaxConcurrentConversions)
	metrics.RegisterConversionGauges(
		func() float64 { return float64(conversions.Active()) },
		func() float64 { return float64(conversions.Limit()) },
	)
	return &Handler{
		cfg:              cfg,
		store:            store,
		admin:            admin,
		nav:              nav,
		checker:          checker,
		db:               db,
		limiter:          ratelimit.New(cfg.LoginRateLimitPerMinute, time.Minute),
		redeemLimiter:    ratelimit.New(cfg.RedeemRateLimitPerMinute, time.Minute),
		inviteLimiter:    ratelimit.New(cfg.InvitationRateLimitPerMinute, time.Minute),
		telemetryLimiter: ratelimit.New(cfg.TelemetryRateLimitPerMinute, time.Minute),
		media:            newMediaProxy(nav, cfg, logger),
		artwork:          newArtworkProxy(nav, cfg, logger),
		conversions:      conversions,
		history:          historyStore,
		meta:             metaStore,
		playlistEdits:    newPlaylistEditLocks(),
		metrics:          metrics,
		logger:           logger,
	}
}

func (h *Handler) pingDatabase(ctx context.Context) error {
	return h.db.Ping(ctx)
}

func (h *Handler) pingNavidrome(ctx context.Context) error {
	return h.nav.PingHealth(ctx)
}

// NewRouter assembles the public service. Health and metrics endpoints are
// private: the published Nginx entry point routes only /api/v1 and the web
// app, so they are reachable solely from the internal networks.
//
// The shared middleware runs inside the chi router so the request log can
// resolve the matched route template, which keeps concrete URL identifiers
// out of the logs.
func NewRouter(h *Handler, mw *httpx.Middleware, metricsHandler http.Handler) http.Handler {
	root := http.NewServeMux()
	root.HandleFunc("/healthz", handleHealthz)
	root.HandleFunc("/readyz", handleReadyz(h))
	if metricsHandler != nil {
		root.Handle("/metrics", noStore(metricsHandler))
	}

	router := chi.NewRouter()
	router.Use(mw.Wrap)
	genapi.HandlerWithOptions(h, genapi.ChiServerOptions{
		BaseRouter: router,
		// Generated request validation failures (missing or malformed
		// parameters) become Problem Details instead of plain-text errors.
		ErrorHandlerFunc: handleValidationError,
	})

	root.Handle("/", router)
	return root
}

// noStore keeps monitoring responses out of every cache on the path.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// handleValidationError reports binding failures without echoing request values.
func handleValidationError(w http.ResponseWriter, r *http.Request, _ error) {
	problem.Write(w, r, http.StatusBadRequest, "A required parameter is missing or invalid.")
}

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
