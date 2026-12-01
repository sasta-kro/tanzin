package config

import (
	"os"
	"path/filepath"
	"testing"
)

func baseEnv() map[string]string {
	return map[string]string{
		"TANZIN_DATABASE_URL":        "postgres://tanzin:t@localhost:5432/tanzin",
		"TANZIN_NAVIDROME_BASE_URL":  "http://navidrome:4533",
		"TANZIN_ALLOWED_ORIGINS":     "https://tanzin.example",
		"TANZIN_TRUSTED_PROXY_CIDRS": "172.28.0.10/32",
		"TANZIN_TRACES_SAMPLE_RATIO": "0.5",
	}
}

func withEnv(t *testing.T, values map[string]string) {
	t.Helper()
	for _, key := range []string{
		"TANZIN_DATABASE_URL", "TANZIN_DATABASE_URL_FILE", "TANZIN_NAVIDROME_BASE_URL",
		"TANZIN_ALLOWED_ORIGINS", "TANZIN_TRUSTED_PROXY_CIDRS", "TANZIN_TRACES_SAMPLE_RATIO",
		"TANZIN_TELEMETRY_RATE_LIMIT_PER_MINUTE", "TANZIN_OTEL_EXPORTER_OTLP_ENDPOINT",
	} {
		_ = os.Unsetenv(key)
	}
	for key, value := range values {
		_ = os.Setenv(key, value)
	}
}

func TestLoadRequiresDatabase(t *testing.T) {
	withEnv(t, baseEnv())
	deleteEnv := baseEnv()
	deleteEnv["TANZIN_DATABASE_URL"] = ""
	withEnv(t, deleteEnv)
	if _, err := Load(); err == nil {
		t.Fatal("missing database URL accepted")
	}
}

// Secret-file injection reads the first line, trims whitespace and keeps the
// environment free of credentials.
func TestLoadDatabaseURLFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "database_url")
	if err := os.WriteFile(path, []byte("  postgres://tanzin:secret-file@db:5432/tanzin  \ntrailing\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := baseEnv()
	env["TANZIN_DATABASE_URL"] = ""
	env["TANZIN_DATABASE_URL_FILE"] = path
	withEnv(t, env)

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DatabaseURL != "postgres://tanzin:secret-file@db:5432/tanzin" {
		t.Fatalf("database URL = %q", cfg.DatabaseURL)
	}
}

func TestLoadDatabaseURLFileEmpty(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "database_url")
	if err := os.WriteFile(path, []byte("   \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := baseEnv()
	env["TANZIN_DATABASE_URL"] = ""
	env["TANZIN_DATABASE_URL_FILE"] = path
	withEnv(t, env)
	if _, err := Load(); err == nil {
		t.Fatal("empty secret file accepted")
	}
}

func TestLoadTelemetryDefaults(t *testing.T) {
	withEnv(t, baseEnv())
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TelemetryRateLimitPerMinute != 30 {
		t.Fatalf("telemetry rate limit = %d", cfg.TelemetryRateLimitPerMinute)
	}
	if cfg.OTLPEndpoint != "" {
		t.Fatalf("OTLP endpoint = %q, want disabled by default", cfg.OTLPEndpoint)
	}
	if !cfg.OTLPInsecure {
		t.Fatal("private-network OTLP should default to plaintext")
	}
	if cfg.TracesSampleRatio != 0.5 {
		t.Fatalf("sample ratio = %v", cfg.TracesSampleRatio)
	}
}

func TestLoadRejectsBadSampleRatio(t *testing.T) {
	env := baseEnv()
	env["TANZIN_TRACES_SAMPLE_RATIO"] = "1.5"
	withEnv(t, env)
	if _, err := Load(); err == nil {
		t.Fatal("out-of-range sample ratio accepted")
	}
}
