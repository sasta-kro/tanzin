package config

import (
	"fmt"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config carries every runtime setting for the API. All values come from the
// environment so containers stay immutable.
type Config struct {
	ListenAddr              string
	DatabaseURL             string
	NavidromeBaseURL        string
	NavidromeUserHeader     string
	NavidromeClientName     string
	SessionTTL              time.Duration
	CookieName              string
	CookieSecure            bool
	AllowedOrigins          []string
	TrustedProxyCIDRs       []netip.Prefix
	LoginRateLimitPerMinute int
	// RedeemRateLimitPerMinute bounds invitation redemption attempts and
	// InvitationRateLimitPerMinute bounds admin invitation issuance, both per
	// client address.
	RedeemRateLimitPerMinute     int
	InvitationRateLimitPerMinute int
	// MaxConcurrentConversions bounds live on-demand audio conversions
	// globally, starting at one per the playback contract. A slot covers the
	// whole owned upstream conversion lifecycle, including draining the
	// encoder after a listener disconnects. Requests beyond the bound fail
	// fast with a retryable busy outcome.
	MaxConcurrentConversions int
	LogLevel                 string
}

// Load reads the TANZIN_-prefixed environment variables. CookieSecure defaults
// to true so a forgotten setting fails towards the safer production behavior.
func Load() (Config, error) {
	cfg := Config{
		ListenAddr:                   env("TANZIN_LISTEN_ADDR", ":8080"),
		DatabaseURL:                  os.Getenv("TANZIN_DATABASE_URL"),
		NavidromeBaseURL:             os.Getenv("TANZIN_NAVIDROME_BASE_URL"),
		NavidromeUserHeader:          env("TANZIN_NAVIDROME_USER_HEADER", "Remote-User"),
		NavidromeClientName:          env("TANZIN_NAVIDROME_CLIENT_NAME", "tanzin-api"),
		CookieName:                   env("TANZIN_COOKIE_NAME", "tanzin_session"),
		CookieSecure:                 envBool("TANZIN_COOKIE_SECURE", true),
		LoginRateLimitPerMinute:      envInt("TANZIN_LOGIN_RATE_LIMIT_PER_MINUTE", 60),
		RedeemRateLimitPerMinute:     envInt("TANZIN_REDEEM_RATE_LIMIT_PER_MINUTE", 10),
		InvitationRateLimitPerMinute: envInt("TANZIN_INVITATION_RATE_LIMIT_PER_MINUTE", 30),
		MaxConcurrentConversions:     envInt("TANZIN_MAX_CONCURRENT_CONVERSIONS", 1),
		LogLevel:                     env("TANZIN_LOG_LEVEL", "info"),
	}

	var err error
	if cfg.SessionTTL, err = time.ParseDuration(env("TANZIN_SESSION_TTL", "720h")); err != nil {
		return cfg, fmt.Errorf("TANZIN_SESSION_TTL: %w", err)
	}
	if cfg.DatabaseURL == "" {
		return cfg, fmt.Errorf("TANZIN_DATABASE_URL is required")
	}
	if cfg.NavidromeBaseURL == "" {
		return cfg, fmt.Errorf("TANZIN_NAVIDROME_BASE_URL is required")
	}
	cfg.NavidromeBaseURL = strings.TrimRight(cfg.NavidromeBaseURL, "/")

	cfg.AllowedOrigins = []string{}
	for _, origin := range strings.Split(env("TANZIN_ALLOWED_ORIGINS", ""), ",") {
		origin = strings.TrimSpace(origin)
		if origin == "" {
			continue
		}
		cfg.AllowedOrigins = append(cfg.AllowedOrigins, strings.TrimSuffix(origin, "/"))
	}
	if len(cfg.AllowedOrigins) == 0 {
		return cfg, fmt.Errorf("TANZIN_ALLOWED_ORIGINS must list at least one origin")
	}

	for _, cidr := range strings.Split(env("TANZIN_TRUSTED_PROXY_CIDRS", ""), ",") {
		cidr = strings.TrimSpace(cidr)
		if cidr == "" {
			continue
		}
		prefix, err := netip.ParsePrefix(cidr)
		if err != nil {
			return cfg, fmt.Errorf("TANZIN_TRUSTED_PROXY_CIDRS: %w", err)
		}
		cfg.TrustedProxyCIDRs = append(cfg.TrustedProxyCIDRs, prefix)
	}
	if len(cfg.TrustedProxyCIDRs) == 0 {
		return cfg, fmt.Errorf("TANZIN_TRUSTED_PROXY_CIDRS must list at least one proxy network")
	}

	return cfg, nil
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.ParseBool(raw)
	if err != nil {
		return fallback
	}
	return value
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return value
}
