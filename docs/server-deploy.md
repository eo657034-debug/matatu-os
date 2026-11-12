# One-command server deploy

The reference deployment is one Ubuntu/Debian server: Caddy terminates TLS and
serves the four web apps, a systemd unit runs the API, and PostgreSQL is
reachable from that host. Two scripts cover the whole lifecycle:

| Script | When | What it does |
| --- | --- | --- |
| [`scripts/server-provision.sh`](../scripts/server-provision.sh) | Once per server | Installs Node.js 22, corepack, Caddy and the service user; writes the Caddyfile, the systemd unit and `/etc/matatu-os/api.env` from templates |
| [`scripts/deploy.sh`](../scripts/deploy.sh) | Every release | Builds the four web apps and the API, swaps the bundles in, optionally migrates, restarts the API, checks health, reloads Caddy |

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
- A PostgreSQL database and its connection URL.
- Ports 80 and 443 open. Do not expose 8080: in `NODE_ENV=production` the API binds `127.0.0.1` by default, so only Caddy on the same host can reach it. Set `HOST` only if a different ingress must reach the process directly.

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

Then fill in the API environment and deploy:

```bash
sudo editor /etc/matatu-os/api.env         # DATABASE_URL, JWT_SECRET, keys, origins
sudo bash scripts/deploy.sh --migrate
```

`--migrate` applies checked-in migrations. On a database with real data, take a
backup first with [`scripts/backup-db.sh`](../scripts/backup-db.sh); without the
flag the deploy only reports whether migrations are pending.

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
4. optionally runs `prisma migrate deploy`, or prints pending migrations;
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

Database migrations are one-way; restore from the backup taken before
`--migrate` using [`scripts/restore-db.sh`](../scripts/restore-db.sh).

## Checks

```bash
systemctl status matatu-api caddy
curl -fsS https://<API_HOST>/api/v1/health/live
curl -fsS https://<API_HOST>/api/v1/health/ready
journalctl -u matatu-api -n 50 --no-pager
journalctl -u caddy -n 50 --no-pager
```

| Symptom | Cause |
| --- | --- |
| Caddy serves no certificate | DNS not pointing at the server yet; Caddy retries. Check `journalctl -u caddy` |
| Deploy exits with "did not become ready" | `journalctl -u matatu-api`; usually a missing or placeholder API env value, or an unreachable database |
| Sign-in fails with a CORS error | `WEB_ORIGIN` and `ADDITIONAL_WEB_ORIGINS` in `api.env` must list the exact HTTPS hostnames |
| API restarts in a loop after provisioning | `corepack` cannot write to `/var/lib/matatu-os`; the unit sets `COREPACK_HOME` and `StateDirectory` for that path |
| Fresh deploy 404s on deep links | The bundle was copied without `index.html`, or Caddy's `try_files` block was replaced |
