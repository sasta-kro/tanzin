# Tanzin production operator notes (increment 06)

Internal operations guidance. Not public documentation. Target host: headless
Fedora Server VM, 4 GB RAM, 1-2 vCPUs, Linux AMD64, Docker Compose v2.

## One-time guest preparation

```bash
sudo dnf install -y docker-compose-plugin git   # docker engine assumed present
sudo systemctl enable --now docker
```

Persistent layout (spec section 8.2), created by `scripts/prod-bootstrap.sh`:

```text
/srv/tanzin/
  music/             source media, read-only in the engine, prelabeled
  navidrome-data/    engine SQLite + caches (uid 65534)
  postgres/          Tanzin PostgreSQL (uid 70)
  observability/     prometheus/, grafana/ bounded storage
  backups/           rotating dumps, never media
  secrets/           five files, mode 600, directory 700
  state/             deploy snapshots
```

## SELinux labeling (Fedora specific)

Docker's `:z` flag is used on Tanzin-owned bind mounts (postgres,
navidrome-data, observability) because Docker manages their content. The
music library is NOT relabeled from inside compose; label it once on the
guest so a container start never rewrite labels across a whole disk:

```bash
sudo semanage fcontext -a -t container_file_t "/srv/tanzin(/.*)?"
sudo restorecon -R /srv/tanzin
```

`scripts/prod-preflight.sh` verifies the context with `stat -c '%C'` and
reports the exact `semanage`/`restorecon` fix for any wrong label. Music on a
separate HDD mount: label that mount point the same way and confirm the
mount survives reboots (`/etc/fstab`).

## Secret provisioning

```bash
scripts/prod-bootstrap.sh --data-root /srv/tanzin --secrets-dir /srv/tanzin/secrets \
    --music-dir /srv/tanzin/music
```

Generates `postgres_password`, `tanzin_database_url`,
`navidrome.env` (including a fresh `ND_PASSWORDENCRYPTIONKEY`),
`grafana_admin_password`, and a placeholder `tunnel_token`. Replace the
placeholder with the real Cloudflare connector token. Rotation: rerun with
`--force` (rotating the PostgreSQL password requires updating both
`postgres_password` and `tanzin_database_url` together), then restart the
stack. Never commit the secrets directory.

## First start and every upgrade

```bash
cp .env.production.example /srv/tanzin/tanzin.env   # edit paths and origin
chmod 600 /srv/tanzin/tanzin.env
scripts/prod-preflight.sh --data-root /srv/tanzin --secrets-dir /srv/tanzin/secrets \
    --music-dir /srv/tanzin/music
scripts/prod-deploy.sh --env-file /srv/tanzin/tanzin.env deploy
```

The deploy command snapshots the running image identifiers into
`/srv/tanzin/state/`, builds, applies and gates on the API readiness probe.
Rollback: `scripts/prod-deploy.sh --env-file /srv/tanzin/tanzin.env rollback`.
Database migrations are forward-only; a rollback across a schema change
requires the restore procedure against a pre-upgrade backup, not just the old
image.

If the very first start is interrupted (power loss, full disk), the postgres
data directory can end up half-initialized: the role exists but the `tanzin`
database does not, and every later start skips initialization because the
directory is not empty. Symptom: the API log shows
`FATAL: database "tanzin" does not exist` while postgres reports healthy.
Remedy on a fresh installation with no data to lose: stop the stack, remove
the contents of `/srv/tanzin/postgres`, start again.

## Cloudflare Tunnel (manual provisioning)

1. Cloudflare dashboard: create a tunnel for `tanzin.sasta.dev`; copy the
   connector token into `/srv/tanzin/secrets/tunnel_token`.
2. Tunnel ingress rules (dashboard-managed):
   `tanzin.sasta.dev -> http://nginx:8080`. Keep `no TLS verify` unnecessary
   (origin is plain HTTP inside the private network) and enable
   `Cloudflare Access` off (listener accounts are managed by Tanzin).
3. Cloudflare caching must stay disabled for the hostname (audio streams are
   per-listener authorized; the API already answers Cache-Control no-store).
4. Confirm the deployment is compliant for sustained audio streaming per the
   applicable Cloudflare plan terms before public release (spec 10.1); if
   not, switch the ingress to direct HTTPS or a VPS relay without touching
   application code.
5. cloudflared reads the token from the mounted secret file via the
   `run --token-file` subcommand flag. Without a valid token it exits, and
   the stack stays private (fail closed). Flag placement matters: the
   `--metrics` and `--no-autoupdate` flags belong to the parent `tunnel`
   command, `--token-file` to `run`; either flag on the wrong level aborts
   startup with `flag provided but not defined`.

Access Grafana through an SSH tunnel: `ssh -L 3000:172.32.0.50:3000 guest`
(IP is fixed by compose). Sign in with the Grafana admin user and
`grafana_admin_password` secret.

## Observability

- Prometheus scrapes api `/metrics`, the engine's
  `/tanzin-engine-metrics`, cloudflared `:2000`, node-exporter `:9100`.
  Retention bounded to 15 days and 2 GB (configurable in the env file).
- Alert rules live in `infra/observability/alerts.yml`; review thresholds
  after the first weeks of real measurements. Notification channels are a
  release decision (increment 08).
- Dashboards provision automatically: Tanzin Service, Tanzin Playback,
  Tanzin Host. An unparsable dashboard file is skipped silently by Grafana,
  so CI validates every dashboard as JSON first.
- Traces (optional): set `TANZIN_OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318`
  in the env file and start with `--profile traces`. Sampling defaults to
  10 percent. Jaeger runs with bounded in-memory storage and loses recent
  traces on restart by design. Reach its UI through an SSH tunnel to
  172.32.0.70:16686.
- Log retention: every service uses the local json-file driver, 10 MB x 3
  files.

## Backups

```bash
scripts/prod-backup.sh --env-file /srv/tanzin/tanzin.env
```

Performs a PostgreSQL logical dump, a hot SQLite online backup of the engine
database, writes a counts manifest and packages the secret material (mode
600) under `/srv/tanzin/backups/tanzin-backup-<utc timestamp>/`. Keeps the
newest 14. Excludes caches, metrics and media. An engine count that cannot
be read records JSON null, and restore skips a null field instead of
comparing garbage.

Off-host copy is mandatory (spec 10.3): at least one recent backup must
leave the guest after every run, for example

```bash
scp -r /srv/tanzin/backups/tanzin-backup-<ts> backup-host:tanzin/
```

Source media is not backed up by this script: document separately which
recordings are irreplaceable and keep an independent copy of those.

## Restore

```bash
scripts/prod-restore.sh --backup-dir /srv/tanzin/backups/tanzin-backup-<ts> \
    --data-root /tmp/tanzin-restore --secrets-dir /tmp/tanzin-restore-secrets --rehearsal
```

Refuses any data root that backs a running container, requires an empty
target, verifies checksums and dump readability before writing, restores
into a disposable compose project and compares user, session, play-event,
playlist and starred counts against the manifest (fields recorded as null
are skipped). Nothing is deleted on failure by default: automatic teardown
of the disposable target happens only with `--rehearsal`, so a real
recovery keeps its evidence and restored secret material. Drop `--rehearsal`
for a real disaster recovery: point `--data-root` at the fresh production
layout after stopping the stack, verify, then start.

Rehearsed end to end locally on the disposable stack (2026-12-01): cold
start, metrics, traces, alerts, dashboards, backup, teardown and restore
with counts verification all passed; evidence and logs under the increment
06 scratch directory.

## Fedora-specific checks remaining for increment 08

- Physical run of preflight + deploy on the actual VM (SELinux context
  verification is real only on Fedora; local checks reported SKIPPED).
- node-exporter host mounts: the `/:/host:ro,rslave` mount requires the
  systemd default of a shared root mount, which Docker Desktop does not
  provide; local rehearsal scaled it to zero. Verify on the real guest.
- cloudflared registration with the real tunnel token and reachability from
  representative networks.
- Resource budgets under real load: the compose limits (API 256M, engine
  768M, PostgreSQL 384M, Prometheus 512M, Grafana 256M) leave roughly
  1.4 GB for the guest OS and transcoding headroom; measure and tune.
- Disk pressure alerting against the real mounts (root and the music disk).
