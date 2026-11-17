# One-command server deploy

The reference deployment is one Ubuntu/Debian server: Caddy terminates TLS and
serves the four web apps, a systemd unit runs the API, and PostgreSQL is
reachable from that host. Two scripts cover the whole lifecycle:

| Script | When | What it does |
| --- | --- | --- |
| [`scripts/server-provision.sh`](../scripts/server-provision.sh) | Once per server | Installs Node.js 22, corepack, Caddy, PostgreSQL 18 (PGDG), a UFW firewall, 2 GB swap and unattended security updates; creates the service user, the database and its role, the bundle directories, generated secrets in `/etc/matatu-os/api.env`, the nightly backup cron and log rotation; writes the Caddyfile and the systemd unit |
| [`scripts/deploy.sh`](../scripts/deploy.sh) | Every release | Builds the four web apps and the API, swaps the bundles in, backs up the database before `--migrate`, restarts the API, checks health, reloads Caddy |

Both read `/etc/matatu-os/site.env` (falling back to `deploy/site.env`). Start
from [`deploy/site.env.example`](../deploy/site.env.example). API secrets live
apart in `/etc/matatu-os/api.env`, rendered from
[`deploy/env.production.example`](../deploy/env.production.example); it is never
committed and the API refuses to start while it still contains `REPLACE_`
placeholders.

## Prerequisites

- A server with root access (Ubuntu 22.04/24.04 or Debian 12 tested shape).
- DNS `A`/`AAAA` records for the admin, creator, driver, passenger and API
  hostnames, all pointing at the server.
- At least 4 GB RAM (2 GB works for the API but leaves little for builds and
  PostgreSQL), 2 vCPU and 80 GB of disk.
- Ports 80 and 443 reachable from the internet, and SSH on whatever port you set
  as `SSH_PORT`. Do not expose 8080: in `NODE_ENV=production` the API binds
  `127.0.0.1` by default, so only Caddy on the same host can reach it. Set
  `HOST` only if a different ingress must reach the process directly.
- Provisioning creates PostgreSQL, the database, its role and a random password
  itself. If you already have a managed database, fill `DATABASE_URL` in
  `api.env` before deploying and the generated one is ignored.

## First time

```bash
sudo apt-get update && sudo apt-get install -y git
sudo git clone <repository-url> /srv/matatu-os
cd /srv/matatu-os

sudo install -d -m 0755 /etc/matatu-os
sudo install -m 0600 deploy/site.env.example /etc/matatu-os/site.env
sudo editor /etc/matatu-os/site.env        # real hostnames + ACME email

sudo bash scripts/server-provision.sh
```

Provisioning is idempotent: an existing `api.env`, Caddyfile or unit is left in
place apart from the Caddyfile, which is re-rendered from the repository copy.
It also:

- creates the `matatu_api` role, the `matatu_os` database and a random password,
  and writes `DATABASE_URL` into `api.env` only while it still says `REPLACE_`;
- generates `JWT_SECRET`, `FIELD_ENCRYPTION_KEY`, `METRICS_TOKEN` and a
  `SUBSCRIPTION_CALLBACK_TOKEN` only while those values are untouched;
- opens only SSH (from `SSH_PORT`), 80 and 443 in UFW, leaving PostgreSQL and the
  API on loopback;
- adds 2 GB of swap and unattended security upgrades;
- installs `/etc/cron.d/matatu-backup`, which dumps the database nightly at
  02:15 into `BACKUP_DIR`, keeps 14 days, logs to
  `/var/log/matatu-backup.log`, and rsyncs off-host when `BACKUP_REMOTE` is set.

Copy `FIELD_ENCRYPTION_KEY` into a password manager before importing any real
data: without it, encrypted phone numbers and TOTP secrets cannot be read. If
you are restoring a dump from another deployment, replace
`FIELD_ENCRYPTION_KEY` with that deployment's key first — do not let the freshly
generated one stand in for it.

Then fill in the remaining API environment and deploy:

```bash
sudo editor /etc/matatu-os/api.env         # origins, PUBLIC_API_BASE_URL, MPESA_*
sudo bash scripts/deploy.sh --migrate
```

`--migrate` dumps the database to `BACKUP_DIR` first and aborts if that backup
fails, then applies checked-in migrations. Without the flag the deploy only
reports whether migrations are pending. `--no-backup` skips the dump and is only
for a throwaway database; migrations are never rolled back automatically.

## Every release

```bash
cd /srv/matatu-os
sudo bash scripts/deploy.sh                 # add --pull to fast-forward first
```

The script:

1. installs dependencies from the lockfile and regenerates the Prisma client;
2. builds the four bundles with `VITE_API_URL=https://<API_HOST>` and builds the
   API to `backend/dist`;
3. copies each bundle to `/srv/matatu-os/apps/<app>/dist.new`, keeps the current
   `dist` as `dist.prev`, then swaps the new one in;
4. with `--migrate`, dumps the database to `BACKUP_DIR` (aborting on failure)
   and runs `prisma migrate deploy`; without it, prints pending migrations;
5. restarts `matatu-api` and polls `http://127.0.0.1:<PORT>/api/v1/health/ready`
   for 60 seconds;
6. validates and reloads Caddy.

If the API does not become ready, the deploy restores `backend/dist.prev`,
restarts the API and exits non-zero. The web bundles stay on the new release;
roll them back per app if needed (below).

## Dry run

The dry run needs no root and changes nothing:

```bash
bash scripts/deploy.sh --dry-run
```

It prints every command with the real paths, hosts and API URL, so the plan can
be reviewed before running it on the server.

## Rollback

Web bundles keep one previous copy:

```bash
cd /srv/matatu-os/apps/admin
mv dist dist.new && mv dist.prev dist && rm -rf dist.new
```

Repeat for `creator`, `driver` and `passenger`. Caddy serves static files, so no
reload is needed.

The API keeps `backend/dist.prev` from just before the last build:

```bash
cd /srv/matatu-os
rm -rf backend/dist && mv backend/dist.prev backend/dist
sudo systemctl restart matatu-api
```

Database migrations are one-way; restore from the dump that `--migrate` wrote to
`BACKUP_DIR` (or the nightly one) using
[`scripts/restore-db.sh`](../scripts/restore-db.sh). A deploy run with
`--no-backup` has no fresh dump to fall back on.

## Monitoring

`/api/v1/health/live` and `/api/v1/health/ready` are public and cheap enough to
poll from outside. Metrics are not: Caddy answers 404 on `/api/v1/metrics` from
the internet, and Prometheus scrapes `127.0.0.1:8080` with the `METRICS_TOKEN`
that provisioning generated into `api.env`. The scrape job, the useful series
and the suggested alert rules are in
[`docs/staging-https-runbook.md`](staging-https-runbook.md) §7. Nothing alerts
anyone until Prometheus, Alertmanager and a notification channel (email, Slack,
PagerDuty) exist — the API only exposes the numbers.

## Checks

```bash
systemctl status matatu-api caddy postgresql
curl -fsS https://<API_HOST>/api/v1/health/live
curl -fsS https://<API_HOST>/api/v1/health/ready
journalctl -u matatu-api -n 50 --no-pager
journalctl -u caddy -n 50 --no-pager
sudo ufw status verbose
pg_isready
cat /etc/cron.d/matatu-backup
tail -n 20 /var/log/matatu-backup.log
ls -lh /var/backups/matatu
```

| Symptom | Cause |
| --- | --- |
| Caddy serves no certificate | DNS not pointing at the server yet; Caddy retries. Check `journalctl -u caddy` |
| Deploy exits with "did not become ready" | `journalctl -u matatu-api`; usually a missing or placeholder API env value, or an unreachable database |
| Sign-in fails with a CORS error | `WEB_ORIGIN` and `ADDITIONAL_WEB_ORIGINS` in `api.env` must list the exact HTTPS hostnames |
| API restarts in a loop after provisioning | `corepack` cannot write to `/var/lib/matatu-os`; the unit sets `COREPACK_HOME` and `StateDirectory` for that path |
| Fresh deploy 404s on deep links | The bundle was copied without `index.html`, or Caddy's `try_files` block was replaced |
| Deploy aborts at "Backing up the database" | `pg_dump` failed, so migrations never ran. `tail /var/log/matatu-backup.log`; usually `DATABASE_URL` in `api.env` points at a database the `matatu` user cannot reach. Fix it, or pass `--no-backup` only for a throwaway database |
| Deploy exits with "DATABASE_URL must be set in api.env" | The env file still has the `REPLACE_` placeholder, or was not loaded. Provisioning only fills it while the placeholder is present |
| No dumps appear in `BACKUP_DIR` | `cat /etc/cron.d/matatu-backup` and `tail /var/log/matatu-backup.log`; the service user must be able to read `api.env` (root:matatu) and write `BACKUP_DIR` |
| `pg_isready` returns no response | PostgreSQL is not installed or not started: `systemctl status postgresql`, `journalctl -u postgresql` |
| SSH refused after provisioning | UFW allows only `SSH_PORT`; if the server listens on a different port, fix `SSH_PORT` in `/etc/matatu-os/site.env` and re-run provisioning (use the provider console if already locked out) |
