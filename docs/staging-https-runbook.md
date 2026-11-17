# Staging and HTTPS runbook

This runbook takes Matatu OS from a local checkout to a staging deployment that
serves HTTPS, fails closed on missing configuration, and exposes metrics only to
an authenticated scraper. Production follows the same shape with production
credentials and `NODE_ENV=production`.

## Topology

```
browser ──HTTPS──> Caddy (443, Let's Encrypt) ──HTTP loopback──> API (127.0.0.1:8080)
                                                        └──> PostgreSQL (managed or TLS)
```

- Caddy terminates TLS and is the only public listener.
- The API binds `PORT`; firewall it so only the proxy host can reach it. With
  `TRUST_PROXY=true`, Express trusts exactly one hop (that proxy); if a client
  can reach 8080 directly it can spoof its IP and evade the per-IP login
  limiter. Use a hop count when more proxies stack in front.
- The browser apps are static Vite builds served by the proxy (or a CDN). Every
  origin that signs in must be listed as an exact scheme + host: the operator
  console in `WEB_ORIGIN`, the rest in comma-separated `ADDITIONAL_WEB_ORIGINS`.
  Entries with a path or plain HTTP are rejected at startup in production.

Ready-made examples:

- [`deploy/Caddyfile.example`](../deploy/Caddyfile.example)
- [`deploy/matatu-api.service`](../deploy/matatu-api.service)
- [`deploy/env.staging.example`](../deploy/env.staging.example)

## 1. DNS and certificates

1. Point `api.staging.example.com` and `admin.staging.example.com` at the proxy
   host.
2. Run Caddy with the example file; it requests and renews certificates from
   Let's Encrypt automatically.
3. Confirm `curl -I https://api.staging.example.com/api/v1/health/live` shows a
   valid certificate and `Strict-Transport-Security`.

## 2. Secrets

Render `/etc/matatu-os/api.env` from `deploy/env.staging.example` and a secret
manager. Install it as `0600` (`install -m 600 -o root -g matatu ...`). Never
commit it; `.gitignore` already excludes `.env*`.

- `JWT_SECRET` and `FIELD_ENCRYPTION_KEY` must be unique 32+ character / 64-hex
  secrets. `FIELD_ENCRYPTION_KEY` encrypts phone numbers and TOTP secrets; there
  is no automatic re-encryption, so rotating it needs a planned migration.
- `METRICS_TOKEN` is a bearer token (`openssl rand -hex 32`). When it is empty,
  `GET /api/v1/metrics` returns 404 on loopback; through Caddy it is always 404.
  Metrics are never public.
- `MPESA_CALLBACK_TOKEN` authenticates callback payloads. It is required when
  `NODE_ENV=production`.
- Staging keeps `PAYOUT_MODE=disabled` and sandbox Daraja credentials; live B2C
  belongs in production only.

## 3. Deploy

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm db:deploy          # prisma migrate deploy — never migrate dev
sudo systemctl restart matatu-api
```

The four browser apps are built separately and must know the public API origin
at build time — a Vite build baked without `VITE_API_URL` falls back to
`<current host>:8080`, which will not exist behind the proxy:

```sh
for app in admin creator driver passenger; do
  VITE_API_URL=https://api.staging.example.com corepack pnpm --filter "@matatu/$app" build
done
```

Copy each `apps/<app>/dist` behind its own hostname in the Caddyfile. If a
deployment serves apps from a path prefix instead of a subdomain, set Vite's
`base` and the API origin's `ADDITIONAL_WEB_ORIGINS` to match.

- `db:deploy` applies checked-in migrations only. Never run `db:migrate`
  (`migrate dev`) or `db:seed` against staging or production: seeding refuses to
  run outside development, and `migrate dev` can reset data.
- CI runs `prisma migrate deploy` and then `prisma migrate diff --exit-code`
  between the deployed schema and `prisma/schema.prisma`, so a model change
  without a migration fails the build instead of reaching a deploy.
- Back up before every deploy (see §6). Migrations are forward-only; roll back
  code freely, but roll back data from a snapshot.

## 4. Process lifecycle and workers

- The API listens behind the proxy with a 30-second request timeout, a
  15-second headers timeout, and a 5-second keep-alive. A stuck client cannot
  hold a connection forever.
- On `SIGTERM`/`SIGINT` the process stops the hold-expiry, SMS outbox, settlement
  and maintenance workers, closes Socket.IO and the listener, disconnects Prisma,
  and exits. A 20-second deadline force-exits if a connection refuses to close.
- An unhandled rejection or uncaught exception is logged by error name/code only
  and triggers the same drain, then a non-zero exit so systemd restarts a clean
  process. Watch `systemctl status matatu-api` for restart loops after a deploy.
- The workers are in-process and safe to run on more than one API instance:
  outbox rows are claimed with `SKIP LOCKED`, and sweeps transition rows with
  conditional updates. Do not disable them in one instance and expect another
  to compensate unless you have verified the other instance is healthy.

## 5. Verify the deployment

```sh
BASE=https://api.staging.example.com

curl -fsS $BASE/api/v1/health/live
curl -fsS $BASE/api/v1/health/ready

# Metrics are never public: Caddy answers 404 whatever token is sent.
curl -s -o /dev/null -w '%{http_code}\n' $BASE/api/v1/metrics               # 404
# Scraped from loopback, they fail closed without the token and succeed with it.
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/v1/metrics                         # 401
curl -fsS -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:8080/api/v1/metrics | head

# CORS: an unlisted origin is rejected.
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example' $BASE/api/v1/health/live   # 403
```

Durability check for rate limits and lockouts:

1. Fail a login five times for the same phone/IP.
2. Confirm the correct password now returns `429 AUTH_RATE_LIMITED`.
3. Restart the API (`sudo systemctl restart matatu-api`).
4. Confirm the same login still returns `429`. In-memory state would have
   forgotten the lockout; the Postgres-backed tracker must not.
5. Clear the test account's lockout by deleting its `AuthLockout` row only if
   this is a disposable staging account.

Rate-limit buckets and lockouts are keyed by a SHA-256 digest, so logs and the
database never contain raw IP addresses or phone numbers.

## 6. Backups and restore

- Managed Postgres: enable automated daily backups plus point-in-time recovery.
- Self-managed Postgres: [`scripts/backup-db.sh`](../scripts/backup-db.sh) takes
  a custom-format dump, writes a SHA-256 sidecar, and prunes dumps older than
  `BACKUP_RETENTION_DAYS` (default 14):

```sh
# /etc/matatu-os/backup.env holds DATABASE_URL and BACKUP_DIR (0600).
DATABASE_URL=... BACKUP_DIR=/backups /srv/matatu-os/scripts/backup-db.sh
```

```cron
# /etc/cron.d/matatu-backup
15 2 * * * matatu . /etc/matatu-os/backup.env; /srv/matatu-os/scripts/backup-db.sh >> /var/log/matatu-backup.log 2>&1
```

- Keep 30 daily and 12 monthly copies off-host, encrypted at rest. Rotate the
  cron log (`/etc/logrotate.d/matatu-backup`: `weekly`, `rotate 8`,
  `compress`, `missingok`).
- Restore with [`scripts/restore-db.sh`](../scripts/restore-db.sh). It verifies
  the checksum, requires an explicit `--yes`, and refuses anything else because
  `pg_restore --clean` drops the target's objects.
- Restore drill quarterly into a disposable database, then run the app's
  migrations and smoke checks against it:

```sh
createdb matatu_restore
DATABASE_URL=postgresql://.../matatu_restore scripts/restore-db.sh /backups/matatu-YYYYMMDDTHHMMSSZ.dump --yes
DATABASE_URL=postgresql://.../matatu_restore corepack pnpm db:deploy
```

- Back up the encryption key and JWT secrets separately from the database.
  Without `FIELD_ENCRYPTION_KEY`, encrypted phone numbers and TOTP secrets are
  unrecoverable.

## 7. Metrics and alerts

Prometheus scrape job. Scrape loopback directly: `deploy/Caddyfile.example`
answers 404 on `/api/v1/metrics` from the internet, so the token never travels
over the public host.

```yaml
scrape_configs:
  - job_name: matatu-api
    scheme: http
    metrics_path: /api/v1/metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/matatu-metrics-token
    static_configs:
      - targets: ["127.0.0.1:8080"]
```

Useful series:

| Series | Meaning |
| --- | --- |
| `matatu_http_requests_total{method,route,status}` | Request volume and error mix by route template |
| `matatu_http_request_duration_seconds_bucket` | Latency histogram (p50/p95/p99) |
| `matatu_db_up` | 1 when the metrics probe reached PostgreSQL |
| `matatu_outbox_pending`, `matatu_outbox_oldest_pending_seconds` | SMS backlog and age |
| `matatu_outbox_sms_total{outcome}` | SMS sent, retried, failed |
| `matatu_jobs_runs_total{job,outcome}` | Worker runs by outcome |
| `matatu_jobs_last_success_timestamp_seconds{job}` | Freshness of each worker |
| `matatu_stale_payments_closed_total`, `matatu_stale_payouts_flagged_total` | Money flows closed or escalated without a provider result |
| `matatu_process_uptime_seconds`, `matatu_process_resident_memory_bytes` | Restart and memory tracking |

Suggested alerts:

- `matatu_db_up == 0` for 2 minutes.
- 5xx ratio above 2% over 5 minutes for `matatu_http_requests_total`.
- p95 latency above 1s for 10 minutes.
- Any sustained 429 spike on `/api/v1/auth/login` (credential stuffing) — pair
  it with the `LOGIN_SPIKE` anomaly audit events.
- `time() - matatu_jobs_last_success_timestamp_seconds{job="settlement_sweep"} > 900`
  (the 5-minute sweep stopped completing).
- `matatu_outbox_oldest_pending_seconds > 600` or a rising
  `matatu_outbox_pending` — SMS delivery or provider configuration is failing.
- `increase(matatu_stale_payouts_flagged_total[1h]) > 0` — a live payout result
  never arrived; reconcile with M-Pesa before approving more payouts.
- `increase(matatu_stale_payments_reconciliation_total[1h]) > 0` — a stale STK
  attempt could not be confirmed with Daraja; check the matching M-Pesa
  statement before trusting the booking or subscription state.

## 8. Rollback

1. Keep the previous release directory and systemd unit pointing at it.
2. Check out the previous release, `corepack pnpm install --frozen-lockfile`,
   `corepack pnpm build`, restart.
3. If a migration must be undone, restore the pre-deploy database snapshot;
   never hand-edit `_prisma_migrations`.

## 9. Security checklist before go-live

- [ ] `NODE_ENV=production`, every `WEB_ORIGIN`/`ADDITIONAL_WEB_ORIGINS` entry and both M-Pesa callback URLs are HTTPS.
- [ ] `.env`/`api.env` is `0600`, owned by root, absent from git history.
- [ ] Port 8080 reachable only from the proxy.
- [ ] `METRICS_TOKEN` set and the scrape token stored outside the repo.
- [ ] `MFA_REQUIRED_ROLES` set once creator/admin factors are enrolled.
- [ ] `PAYOUT_MODE=disabled` until B2C credentials and callback URLs are proven.
- [ ] Nightly `scripts/backup-db.sh` cron installed, checksummed, and off-host.
- [ ] Alerts wired for `matatu_db_up`, outbox backlog, and `settlement_sweep` freshness.
- [ ] Restore drill completed for the current backup set.
- [ ] `TRUST_PROXY` matches the real topology: `true` for exactly one trusted
      proxy (the bundled Caddy), a hop count for a stacked proxy chain.
- [ ] `pnpm audit --prod` reviewed on every deploy: runtime advisories patched,
      and the Expo/Prisma CLI toolchain on the build machine upgraded (its
      advisories are build-time only but still run with developer privileges).
- [ ] `docs/data-protection.md` open items closed: ODPC registration, processor
      agreements, DPIA, financial/GPS retention decisions, audit immutability,
      `FIELD_ENCRYPTION_KEY` rotation rehearsal, and the passenger privacy notice.
- [ ] Passenger export and erasure exercised against staging with a throwaway
      account, and the resulting audit rows checked for personal data.

## 10. Launch gate status (2026-11-10)

Proven locally, no external account needed:

- Production configuration started cleanly: health live/ready 200, metrics 401
  without or with a wrong token and 200 with the right one, allowed origins
  accepted with credentials, unlisted and loopback origins 403, HSTS present.
- Login lockout survived a full process restart, so attempt state is durable in
  PostgreSQL rather than in memory.
- `scripts/backup-db.sh` produced a checksummed dump that restored into a
  disposable database matching the source (3 SACCOs, 7 users, 21 migrations);
  `prisma migrate status` was up to date and `migrate deploy` a no-op.
- Rehearsal repeated on the 2026-11-11 build: production-mode boot passed the
  fail-closed config checks; health live/ready 200; metrics 401 with no or a
  wrong token and 200 with the right one; allowed origin 204 with
  `Access-Control-Allow-Origin`; unlisted origin 403; HSTS present. A callback
  probe carrying `?token=` and `saccoId` produced a request-log line whose URL
  was `/api/v1/payments/mpesa/callback` with zero occurrences of the token, so
  callback secrets no longer reach application logs.

Still blocked on inputs only the operator can supply. Each row names the value
and the check that proves it.

| Gate | Required input | Proof of completion |
| --- | --- | --- |
| Sandbox STK end to end | Daraja sandbox consumer secret (or a complete per-SACCO account); public HTTPS callback URL registered with `?token=` | `GET /api/v1/payments/integration` reports `stk.configured` true, the probe returns `ok:true`, and one STK prompt paid from a real handset settles exactly one payment and three ledger entries |
| Live low-value payout | Per-SACCO B2C initiator name and security credential; HTTPS result and queue-timeout URLs; `PAYOUT_MODE=live` with all three payout limits | One payout at the approval threshold or below is approved by a second administrator and reconciles `PAID` with a real B2C receipt |
| SMS delivery | `AT_API_KEY`, `AT_USERNAME`, `AT_SENDER_ID` | One queued outbox row leaves `QUEUED` and a ticket SMS arrives on a real phone |
| HTTPS deployment | Real hostname, DNS records, TLS certificate | All four consoles load over HTTPS, API CORS accepts them, and `PUBLIC_API_BASE_URL` is reachable from outside the host |
| Compliance | ODPC registration, processor agreements, DPIA, penetration test report | Documents on file; see `docs/data-protection.md` |

Do not flip `PAYOUT_MODE=live` until the sandbox STK row and the payout row are
both checked. `PAYOUT_MODE=disabled` is the correct setting until then.

### What the sandbox STK test already proved (2026-11-11)

With real sandbox credentials in `.env` and a temporary public HTTPS tunnel in
front of the local API:

- Daraja OAuth issued a token, so the consumer key/secret pair is valid.
- `POST .../payments/stk` returned `202` with a `CheckoutRequestID`, and the
  Daraja status query reported `4999` (still processing), i.e. the request was
  genuinely registered.
- A Daraja-shaped `stkCallback` posted to the public HTTPS URL with the query
  token settled the payment: status `VERIFIED`, booking `CONFIRMED`, and three
  ledger entries (10 SACCO / 3 platform / 87 owner on a 100-minor fare).
- Replaying the same callback left three ledger entries and one payment event.
- The same URL without the token returned `401`.
- A success that arrived after the 15-minute sweep had closed the attempt was
  recorded as `RECONCILIATION_REQUIRED`, not credited.

### Real Daraja round trip through a public HTTPS callback (2026-11-12)

Repeated with the live sandbox endpoint and a real request from the API:

- Daraja OAuth returned a token.
- The first STK attempt was rejected with `400.002.02 Invalid CallBackURL`
  because the configured callback was `http://127.0.0.1`. The API now surfaces
  `errorCode`/`errorMessage` from Daraja instead of a generic failure.
- Behind a temporary public HTTPS tunnel, `POST .../payments/stk` returned `202`
  with a `CheckoutRequestID`. Safaricom then delivered a genuine `stkCallback`
  to the tunnel URL for the sandbox test MSISDN, `ResultCode 1037` ("DS timeout
  user cannot be reached"), which the API recorded and used to cancel the order
  with the provider reason. A direct `stkpushquery` confirmed the same `1037`.
- The temporary tunnel and test rows were removed afterwards.

Not yet proven: one real handset approving the prompt and settling a payment.
The sandbox test MSISDN cannot approve a prompt, which is the known sandbox
limitation in `docs/mpesa-sandbox-go-live.md`. Treat that step as open until a
real phone pays through the deployed HTTPS host.

The tunnel was temporary; QUIC did not work on this network and cloudflared had
to run with `--protocol http2`. A permanent deployment must use the real proxy
and certificate described above, not a tunnel.
