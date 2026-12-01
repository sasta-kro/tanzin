# Tanzin increment 01 local workflow, extended for the increment 03 web app.
# The Compose project name is pinned to tanzin-inc01 (compose.yml `name`).

OAPI_VERSION  := v2.9.0
SQLC_VERSION  := v1.31.1
ROOT          := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))

# Scratch directory for dependency caches and Playwright browser downloads.
SCRATCH       := /private/tmp/tanzin-inc03-d90296e
PNPM          := env npm_config_store_dir=$(SCRATCH)/pnpm-store pnpm
PLAYWRIGHT    := env PLAYWRIGHT_BROWSERS_PATH=$(SCRATCH)/ms-playwright npm_config_store_dir=$(SCRATCH)/pnpm-store pnpm

.PHONY: fixtures up bootstrap down logs test test-integration test-ratelimit test-web e2e smoke gen gen-web probe verify prod-config prod-preflight prod-backup prod-restore prod-deploy

## Regenerate the test fixture library (required before the first `up`).
fixtures:
	bash scripts/gen-fixtures.sh

## Start the full stack and run the local bootstrap (fixtures, users, scan).
up:
	bash scripts/gen-fixtures.sh
	bash scripts/bootstrap.sh

## Stop the stack and remove its containers, networks and volumes.
down:
	docker compose down -v --remove-orphans

## Follow service logs.
logs:
	docker compose logs -f --tail=100

## Unit tests for the API module.
test:
	cd services/api && go test ./... -count=1

## Integration tests against the running stack (requires `make up`). Always
## uncached so a replay exercises the live stack. The rate-limit probes are
## ordered separately because they burn the shared per-minute windows.
test-integration:
	cd tests/integration && go test ./... -count=1 -v

## Rate-limit probes against the running stack (requires `make up`). Run
## after the browser suite and before smoke; they deliberately exhaust the
## invitation windows the browser suite needs.
test-ratelimit:
	env TANZIN_RATE_LIMIT_PROBES=1 bash -c 'cd tests/integration && go test ./... -count=1 -v -run "TestRedemptionRateLimit|TestInvitationIssueRateLimit"'

## Unit tests for the web app (queue, persistence).
test-web:
	$(PNPM) --dir apps/web test

## Browser end-to-end tests against the running stack (requires `make up`).
e2e:
	$(PLAYWRIGHT) --dir tests/e2e test

## Docker-requiring smoke checks (requires `make up`). Run last: the smoke
## burst deliberately fills the live login limiter.
smoke:
	bash scripts/smoke.sh

## Regenerate the OpenAPI bindings and database code from the pinned tools.
gen:
	cd services/api && go run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@$(OAPI_VERSION) -config oapi-codegen.yaml $(ROOT)/contracts/openapi/openapi.yaml
	cd services/api && go run github.com/sqlc-dev/sqlc/cmd/sqlc@$(SQLC_VERSION) generate

## Regenerate the TypeScript client from the OpenAPI contract.
gen-web:
	$(PNPM) --dir apps/web gen:client

## Private single-transcode probe for increment 05 (requires `make up`).
probe:
	bash scripts/probe-transcode.sh

## Focused verification used for the increment handoff. The rate-limit
## probes run after the browser suite (whose invitation flow needs the
## windows intact) and the deliberate rate-limit smoke runs last.
verify: test test-web test-integration e2e test-ratelimit smoke

## Resolve the production Compose file (requires an env file modeled on
## .env.production.example). Usage: make prod-config ENV=file.env
prod-config:
	docker compose --env-file $(ENV) -f compose.prod.yml config

## Run the production pre-start mount and secret checks.
prod-preflight:
	bash scripts/prod-preflight.sh --data-root $${TANZIN_DATA_ROOT:?} --secrets-dir $${TANZIN_SECRETS_DIR:?} $${TANZIN_MUSIC_DIR:+--music-dir $${TANZIN_MUSIC_DIR}}

## Backup the running production databases and recovery material.
prod-backup:
	bash scripts/prod-backup.sh --env-file $(ENV)

## Restore a backup into a disposable target and verify the counts.
prod-restore:
	bash scripts/prod-restore.sh --backup-dir $(BACKUP) --data-root $(TARGET) --secrets-dir $(TARGET)-secrets

## Controlled deploy or rollback of the production stack.
prod-deploy:
	bash scripts/prod-deploy.sh --env-file $(ENV) $(CMD)
