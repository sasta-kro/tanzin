# Tanzin

Tanzin is a self-hosted music player for a shared library. It provides private playlists, likes and listening history alongside catalog search, a playback queue, synchronized lyrics and audio quality controls.

Tanzin is in beta.

## How it fits together

| Area | Where to start |
| --- | --- |
| Web UI | [apps/web](apps/web) contains the React routes, shared components, player and browser session state. |
| API | [services/api](services/api) contains the Go service, database migrations and Navidrome integration. |
| API contract | [contracts/openapi](contracts/openapi) defines the API and drives generation for Go and TypeScript. |
| Runtime | [compose.yml](compose.yml) starts development services. [compose.prod.yml](compose.prod.yml) defines the Fedora deployment. Configuration for ingress, the music engine and monitoring lives in [infra](infra). |
| Verification and operations | [tests](tests) contains API integration and browser journeys. [Makefile](Makefile) groups common checks. [scripts](scripts) contains fixture, deployment, backup and restore commands. |

Nginx serves the web bundle and proxies API traffic on the same origin. Tanzin owns application sessions, access rules, listening events and playlist organization in PostgreSQL. Navidrome indexes and streams the mounted music library and stores engine playlist entries and favorites. The browser manages playback and device display preferences. Music storage, database backups and secrets live outside the checkout.

When tracing a change, start with the web route or API operation, follow the contract, then check the Go handler and its storage or engine boundary. For a contract change, update the OpenAPI source and run the generation targets in the Makefile.

## Develop locally

Install Docker with Compose, Go, Node and pnpm. Version pins live in the CI workflow, Go module and workspace package file. The fixture generator also uses FFmpeg. Install frontend dependencies with `pnpm install --frozen-lockfile`.

```sh
make up
make test
make test-web
```

Open Tanzin at `http://localhost:18080`. The development bootstrap creates test accounts and a synthetic catalog. The bootstrap script documents the local fixture credentials. Use these accounts and the development origin for testing.

For a web-only change, rebuild the `nginx` service and refresh that service through Compose. The API and data services can keep running. Use `make test-integration` and the Playwright suite for behaviors that cross service boundaries. Use a disposable test environment for the full `make verify` sequence. Some acceptance cases alter fixture accounts, and the final probes exhaust shared rate-limit windows. `make down` removes development volumes.

## Operate a deployment

Use the [production environment example](.env.production.example) to identify host paths and settings. Provision a dedicated data root and readable music mount on the Fedora host. Keep secret files in the configured secret directory.

1. Check the host's architecture, disk space, memory, existing ports and Docker networks before starting a new Compose project.
2. Provision the service directories and secrets with `scripts/prod-bootstrap.sh`. Run `scripts/prod-preflight.sh` to check mounts, ownership and SELinux access.
3. Verify the pinned revision privately. Confirm service readiness, account provisioning, catalog and audio playback, and backup and restore. Connect the public ingress after the private checks pass.
4. Use `scripts/prod-deploy.sh` for controlled upgrades and image rollback. Take a verified backup before updating an existing deployment. After a schema change, recovery may require restoring the pre-upgrade data as well as the images.

For a handoff, record the Git revision, deployment mode, verification results and any open operational checks. Keep deployment logs and secret values in private operator storage.

## License

Tanzin source code is distributed under the GNU General Public License version 3 only (`GPL-3.0-only`). See [LICENSE](LICENSE). Third-party materials are governed by their own licenses.
