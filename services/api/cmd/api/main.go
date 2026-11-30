package main

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"tanzin/api/db"
	"tanzin/api/internal/accounts"
	"tanzin/api/internal/api"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/config"
	"tanzin/api/internal/history"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/navidrome"
)

func main() {
	if err := run(); err != nil {
		slog.Error("startup failed", slog.Any("error", err))
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	logger := newLogger(cfg.LogLevel)
	slog.SetDefault(logger)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	pool, err := newDatabasePool(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	if err := migrate(cfg.DatabaseURL); err != nil {
		return err
	}

	nav, err := navidrome.NewClient(cfg.NavidromeBaseURL, cfg.NavidromeUserHeader, cfg.NavidromeClientName)
	if err != nil {
		return err
	}

	store := auth.NewStore(pool, cfg.SessionTTL)
	accountStore := accounts.NewStore(pool, store, auth.NewToken)
	historyStore := history.NewStore(pool)
	handler := api.NewHandler(cfg, store, accountStore, nav, nav, pool, historyStore, logger)
	mw := &httpx.Middleware{Logger: logger, TrustedProxyCIDRs: cfg.TrustedProxyCIDRs}
	server := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           api.NewRouter(handler, mw),
		ReadHeaderTimeout: 10 * time.Second,
		// No overall read or write timeout: media streams live for as long as
		// the client keeps them open.
		IdleTimeout: 120 * time.Second,
	}

	shutdownErr := make(chan error, 1)
	go func() {
		<-ctx.Done()
		logger.Info("shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		shutdownErr <- server.Shutdown(shutdownCtx)
	}()

	logger.Info("tanzin api listening",
		slog.String("addr", cfg.ListenAddr),
		slog.String("navidrome", cfg.NavidromeBaseURL))
	serveErr := server.ListenAndServe()
	if !errors.Is(serveErr, http.ErrServerClosed) {
		// Startup failures (e.g. a bound port) must return immediately
		// instead of waiting for a shutdown signal that never arrives.
		stop()
		return serveErr
	}
	// Graceful shutdown was initiated; wait for it to complete.
	if err := <-shutdownErr; err != nil {
		return err
	}
	return nil
}

func newLogger(level string) *slog.Logger {
	var lvl slog.Level
	switch level {
	case "debug":
		lvl = slog.LevelDebug
	case "warn":
		lvl = slog.LevelWarn
	case "error":
		lvl = slog.LevelError
	default:
		lvl = slog.LevelInfo
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: lvl}))
}

func newDatabasePool(ctx context.Context, url string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 10
	cfg.MinConns = 1
	cfg.MaxConnLifetime = time.Hour
	cfg.MaxConnIdleTime = 15 * time.Minute
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

// migrate brings the embedded schema up before the server starts serving.
func migrate(databaseURL string) error {
	sqlDB, err := sql.Open("pgx", databaseURL)
	if err != nil {
		return err
	}
	defer func() { _ = sqlDB.Close() }()

	migrations, err := fs.Sub(db.MigrationsFS, "migrations")
	if err != nil {
		return err
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := provider.Up(ctx); err != nil {
		return err
	}
	return nil
}
