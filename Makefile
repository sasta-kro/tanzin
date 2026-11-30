# Tanzin increment 01 local workflow.
# The Compose project name is pinned to tanzin-inc01 (compose.yml `name`).

OAPI_VERSION  := v2.9.0
SQLC_VERSION  := v1.31.1
ROOT          := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))

.PHONY: fixtures up bootstrap down logs test test-integration smoke gen probe verify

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
## uncached so a replay exercises the live stack.
test-integration:
	cd tests/integration && go test ./... -count=1 -v

## Docker-requiring smoke checks (requires `make up`).
smoke:
	bash scripts/smoke.sh

## Regenerate the OpenAPI bindings and database code from the pinned tools.
gen:
	cd services/api && go run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@$(OAPI_VERSION) -config oapi-codegen.yaml $(ROOT)/contracts/openapi/openapi.yaml
	cd services/api && go run github.com/sqlc-dev/sqlc/cmd/sqlc@$(SQLC_VERSION) generate

## Private single-transcode probe for increment 05 (requires `make up`).
probe:
	bash scripts/probe-transcode.sh

## Focused verification used for the increment handoff.
verify: test test-integration smoke
