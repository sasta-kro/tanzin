package db

import "embed"

// MigrationsFS holds the goose SQL migrations embedded into the binary so the
// API can bring its own schema up at startup.
//
//go:embed migrations/*.sql
var MigrationsFS embed.FS
