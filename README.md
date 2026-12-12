# Matatu OS

Matatu OS is a modular-monolith transport operations and passenger-booking platform for Kenyan SACCOs.

## Architecture and implemented features

Matatu OS is a pnpm TypeScript monorepo. It provides four Vite/React browser applications, an Expo/React Native driver application, one Express API, shared TypeScript contracts/API client/maps, and a Prisma/PostgreSQL data layer. Authenticated Socket.IO trip rooms push GPS reports to the browser maps; 30-second API refreshes recover snapshots when push updates are unavailable.

The four frontends use a shared black-and-white, CSS-based 3D-depth treatment: layered shadows, perspective, and restrained hover lift. It is an interface styling effect, not a 3D vehicle/map simulation or WebGL scene. Reduced-motion preferences are respected.

Implemented API and application workflows include:

- Persistent login sessions, logout, token verification, role checks, active SACCO membership checks, and SACCO-scoped data access.
- SACCO, vehicle, route, fare, trip, booking, and passenger discovery APIs backed by Prisma.
- Driver trip status updates and authenticated GPS reporting for the assigned driver; Leaflet maps show only reported GPS positions, with missing/stale positions labeled rather than simulated.
- Booking holds/capacity checks, M-Pesa STK initiation when configured, callback validation, and a financial ledger.
- Incident reporting and listing, trip manifests, and an admin workspace for fleet, routes/fares, trips, incidents, GPS radar/map, ledger records, and the M-Pesa payout lifecycle.
- Passenger ratings for completed trips, with driver and SACCO-level aggregates surfaced in the driver, admin, and creator apps.
- BASIC/PREMIUM subscription plans: Premium unlocks daily KPI analytics and CSV exports, the financial ledger and payouts, fleet map tracking, and the incidents CRM, while booking, payments, safety reporting, and GPS writes stay available on every plan.
- Durable M-Pesa B2C payouts: `PAYOUT_MODE` controls whether payouts are disabled, simulated for development, or live; live payouts are capped per transaction and per day, limited to the unremitted owner balance, and amounts at or above the approval threshold require a second administrator. Settlement comes only from the signed provider result/timeout callback or an explicit operator reconciliation.
- Audit events for authentication, bookings, trips, fleet/route/fare changes, incidents, payment verification, and payout lifecycle transitions.
- Health/readiness endpoints, request validation, HTTP security headers, structured logging with request IDs, CORS allow-listing, durable Postgres-backed rate limits and login lockouts, and token-gated Prometheus metrics.
- Security hardening: refresh-token rotation with reuse detection and absolute session lifetime, JWT signing-key rotation, login lockouts, TOTP two-factor enrollment with single-use step-up grants and hashed one-time recovery codes for sensitive actions, anomaly alerting, and phone-number/MFA-secret encryption at rest.

The admin overview reports registered/active vehicles, active routes, current active trips, and total fleet capacity. Premium workspaces also get daily KPI analytics, route performance charts, and CSV exports (summary, routes, daily, alerts) under Reports. The finance ledger presents recorded account totals, settled payout totals, and entries; it is not a verified daily collections report.

## Local setup

1. Install Node.js 22+ and pnpm 10+.
2. Copy `.env.example` to `.env`. Set a private, unique 32+ character `JWT_SECRET`, a private `DEV_SEED_PASSWORD` of at least 16 characters, and a unique 32-byte hex `FIELD_ENCRYPTION_KEY` (used to encrypt phone numbers and TOTP secrets at rest). Keep `.env` local and never commit it. The example ships with `PAYOUT_MODE=simulated`; switch it to `disabled` or `live` deliberately.
3. Start PostgreSQL and set `DATABASE_URL` to a database you can create/migrate. The example uses `postgresql://matatu_dev@127.0.0.1:5432/matatu_os`; use your PostgreSQL username, password, and port as needed.
4. Run `pnpm install`.
5. Run `pnpm db:generate`.
6. Apply the checked-in migrations to your local database with `pnpm db:migrate`.
7. Create repeatable demo SACCO data and login accounts with `pnpm db:seed`. This command refuses to run unless `NODE_ENV=development` and `DEV_SEED_PASSWORD` is set.
8. Start the API and four browser apps with `pnpm dev:all`.

Open the apps locally:

| App | URL |
|---|---|
| Platform creator | http://127.0.0.1:3000 |
| SACCO admin | http://127.0.0.1:3001 |
| Driver | http://127.0.0.1:3002 |
| Passenger | http://127.0.0.1:3003 |

The API is available at `http://127.0.0.1:8080` and the role-based app namespaces are exposed as `/api/creator`, `/api/admin`, `/api/driver`, and `/api/passenger` in addition to the stable `/api/v1` routes. Development mode permits the local browser apps and the legacy loopback test ports for compatibility while the deployment configuration stays locked to `WEB_ORIGIN` plus any comma-separated `ADDITIONAL_WEB_ORIGINS` (creator, driver and passenger consoles).

### Horizontal realtime deployment

Set `REDIS_URL=redis://...` on every API instance to share Socket.IO room events across restarts and replicas. One Redis backplane also prevents a GPS or booking update published by one instance from being invisible to passengers connected to another. The API remains usable with `REDIS_URL` blank for a single-instance deployment, and PostgreSQL polling endpoints continue to provide recovery snapshots.

### Installable browser and Windows apps

Each browser dashboard is an installable PWA with its own name, icon, and standalone window. Start the local apps with `pnpm dev:all`, then open each URL above in Microsoft Edge and choose **Settings and more → Apps → Install this site as an app**, or use the **Get the app** card on each sign-in screen. Repeat for each dashboard to add four separate apps to Windows.

To open all four dashboards in Edge app windows, run:

```powershell
corepack pnpm apps:desktop
```

This command starts the local services if they are not already responding, then opens the four dashboard windows. It requires Microsoft Edge and the local PostgreSQL database/configuration. Pass `-App creator|admin|crew|passenger` to open a single app.

To add Start-menu entries for Windows, run:

```powershell
corepack pnpm apps:install
```

This writes a **Matatu OS** folder to the Start menu with one shortcut per app (plus *Matatu OS (all apps)*). Each shortcut starts the stack if needed and opens the dashboard in its own window using the `MatatuOS-Edge` browser profile, so sign-ins persist between launches. Add `-Desktop` to the script to place the same shortcuts on the desktop. The app windows run on `localhost`; if you also browse a dashboard as `127.0.0.1`, sign in again there, because browser sign-ins are stored per origin.

The service worker caches only the app shell (the start page, the manifest, and the hashed build assets) so a previously opened app can still launch when the network drops. API responses, tickets, manifests, and any signed-in data are never cached or served offline. Installation and offline launch require a secure context: `localhost` in local development or HTTPS in production.

Build the production bundles and install/run instructions in one place with:

```powershell
corepack pnpm release:build
```

Then follow [docs/install-apps.md](docs/install-apps.md) for hosting, installation on Android/iPhone/Windows, and the native driver APK.

### Open the apps from a phone, tablet, or another computer

In development the four apps bind to `0.0.0.0` and derive the API host from the page URL, so any device on the same Wi-Fi can use them. Find this computer's LAN address with `ipconfig` (for example `192.168.1.6`) and open:

| App | LAN URL |
|---|---|
| Platform creator | `http://<lan-ip>:3000` |
| SACCO admin | `http://<lan-ip>:3001` |
| Driver | `http://<lan-ip>:3002` |
| Passenger | `http://<lan-ip>:3003` |

The API is at `http://<lan-ip>:8080`. Development CORS accepts private network origins (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, any port); production still requires every exact configured origin (`WEB_ORIGIN` plus `ADDITIONAL_WEB_ORIGINS`).

Each device signs in separately — sessions live in that browser's `sessionStorage`. Windows Firewall may ask to allow Node.js on first inbound access. Plain HTTP is enough to browse and log in, but browser geolocation and PWA installation require a secure context, so driver GPS and "Install this site as an app" need HTTPS (or `localhost`) on phones and tablets.

### Native driver app

The Expo driver app is started separately from the browser apps:

```powershell
corepack pnpm --filter @matatu/driver-native start
```

Set `EXPO_PUBLIC_API_URL` to the API's LAN address when using a physical device; Android emulators default to `http://10.0.2.2:8080`. The app stores its login token with Expo SecureStore and requests foreground/background location permissions when starting a trip. Background GPS behavior must be tested on a physical device; browser GPS behavior is separate.

To build an installable Android APK for crew handsets:

```powershell
corepack pnpm --filter @matatu/driver-native build:apk
```

This runs an EAS cloud build and needs an Expo account with the `matatu-os-driver` project configured (`npx eas-cli init` once) and `EXPO_PUBLIC_API_URL` set to the public HTTPS API. The build prints a download link and QR code; sideloading the APK requires "install unknown apps" permission on the handset. Play Store delivery uses `build:android-store` (AAB) plus `npx eas-cli submit`. See [docs/install-apps.md](docs/install-apps.md).

The seed creates four local-only accounts, all using your `DEV_SEED_PASSWORD`:

| Role | Phone |
|---|---|
| Platform creator | `+254700000001` |
| SACCO admin | `+254700000002` |
| Driver | `+254700000003` |
| Passenger | `+254700000004` |

It also creates a local demo SACCO (`local-demo-sacco`), vehicle, Nairobi–Thika route, stages, fare, scheduled trip, and four local-only accounts. The browser driver app requests geolocation after a trip is marked in transit; location reporting requires device permission, an active network (or later queue flush), and a trip assigned to that driver. Unsent browser GPS breadcrumbs are held in bounded in-memory queues per trip and are lost if the page closes or refreshes. The native driver app uses Expo background location and SecureStore; it also keeps pending location points in memory. The passenger browser app can search, quote, create a booking hold, and see driver-reported locations for in-transit buses in the selected SACCO.

Local development credentials are not production credentials. Replace the seed password locally, and never run the seed against a shared or production database.

Build shared packages before consuming them from an app:

```powershell
corepack pnpm --filter @matatu/shared-types build
corepack pnpm --filter @matatu/api-client build
corepack pnpm --filter @matatu/maps build
```

## Verification

```powershell
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
```

`pnpm test` runs unit tests and database-backed integration tests. Integration tests skip automatically when the configured database is unreachable, and the queue-draining tests (outbox) skip when the database already holds undelivered messages so they never send or mutate another deployment's mail. For a clean run against the database in `DATABASE_URL` without touching its data, use:

```powershell
corepack pnpm test:isolated
```

`test:isolated` creates a throwaway database on the same server, applies every migration, runs the backend suite, and drops it. `.github/workflows/ci.yml` runs the same checks against a PostgreSQL service.

## API and database

The stable API is mounted at `/api/v1`; the same role-oriented route groups are also mounted under `/api/creator`, `/api/admin`, `/api/driver`, and `/api/passenger`. The route groups cover health, authentication, SACCOs, fleet, discovery, routes/fares, trips/tracking, bookings/payments, finance, and incidents. Route-level authorization—not the frontend namespace—determines access.

The Prisma schema and checked-in migrations are under `prisma/`. The repository cannot establish whether a particular database has applied them. Before changing any non-disposable database, inspect its state with `pnpm exec prisma migrate status --schema prisma/schema.prisma` and review the migration SQL. Do not reset or seed a shared/production database.

The browser maps use Leaflet with configurable tile sources. Leave `VITE_MAP_TILE_URL` and `VITE_MAP_TILE_ATTRIBUTION` blank locally to use OpenStreetMap's public tiles (with visible attribution); production deployments must set both to a licensed tile service appropriate to their usage and terms. Passenger location access is authenticated and limited to in-transit trips; the response excludes driver contact details. GPS markers are driver-reported, and positions older than 90 seconds are stale—not a route trace or ETA.

### Two-factor authentication and step-up

Creator and SACCO admin consoles can enroll a TOTP authenticator app under **Settings & help → Two-factor authentication**. Enrolled secrets are AES-GCM encrypted at rest with `FIELD_ENCRYPTION_KEY` and are never returned again after enrollment. Enrollment is confirmed with a working code before the factor becomes usable, and removing it requires a fresh code.

`MFA_REQUIRED_ROLES` controls enforcement. It is empty by default, so existing flows stay unchanged while organizations enroll users. Set it to a comma-separated list such as `CREATOR,SACCO_ADMIN` to require, for those roles, a fresh 6-digit code immediately before M-Pesa disbursements (`finance.disburse`), the M-Pesa credential probe (`payments.integration.probe`), changes to a SACCO's Daraja credentials (`payments.credentials.manage`), staff access changes (`staff.manage`) and platform provisioning (`platform.provision`). Each confirmation mints a single-use grant that expires after five minutes and is consumed by the protected request, so every payout re-challenges; a stolen password or session alone cannot release funds. Five bad authenticator codes lock the factor for 15 minutes, and failures feed the `MFA_FAILURE_SPIKE` anomaly rule.

Confirming an enrollment also issues ten single-use recovery codes in `XXXX-XXXX` format. They are shown once, stored only as SHA-256 hashes, and never written to logs or audit metadata. A recovery code can confirm a step-up action or switch MFA off when the authenticator is lost; each is claimed atomically, so replay fails, and they bypass the per-factor TOTP lockout. Settings & help shows how many remain and offers **Replace recovery codes**, which requires a current authenticator code and invalidates the previous set immediately. Removing MFA deletes every remaining code. `POST /api/v1/auth/mfa/recovery-codes/regenerate` exposes regeneration; `GET /api/v1/auth/mfa/status` reports `recoveryCodes.remaining` and `total`.

### In-app assistant

All four apps carry a floating **Assistant** that answers from live data and performs the actions the signed-in person is allowed to take. It is off by default (`AI_PROVIDER=none`): the panel does not render and the endpoints answer `503`. Set `AI_PROVIDER` (`openai` or `anthropic`), `AI_API_KEY` and `AI_MODEL` to switch it on; `AI_DAILY_MESSAGES` and `AI_ACTION_TTL_MINUTES` bound usage. The model speaks to the API only through a tool layer that calls the real routes as the signed-in user over loopback, so role checks, SACCO membership, entitlement, payout limits, idempotency and audit apply exactly as they do by hand. Every tool result is redacted before it reaches the provider: phone numbers, emails and long secrets are masked and coordinates rounded to ~100 m. Money movements (disbursement, approval) and destructive actions (trip cancellation, refunds) never run from the model: they produce a single-use confirmation card, and the payout routes still demand a step-up authenticator code, so neither a prompt nor a stolen session can move money. Proposals, executions, failures and cancellations are audited. Full operating notes are in [`docs/assistant.md`](docs/assistant.md).

### Real-money controls

Money movement is guarded in depth, and the guards live on the server rather than in the console:

- Every payout is checked against a per-transaction cap (`PAYOUT_MAX_PER_TRANSACTION_MINOR`) and a Nairobi-calendar daily limit (`PAYOUT_DAILY_LIMIT_MINOR`) inside a transaction that locks the SACCO row, so two concurrent requests cannot both slip under a limit. The request schema rejects oversized amounts too.
- Live `VEHICLE_OWNER_PAYOUT` amounts are also capped by the unremitted split balance: payment accruals minus settled payout entries minus payouts still pending or awaiting reconciliation. Driver allowances are an operating expense and are governed by the caps instead.
- A live payout at or above `PAYOUT_APPROVAL_THRESHOLD_MINOR` is recorded as `PENDING` without contacting M-Pesa. A different SACCO admin must claim it with their own step-up grant via `POST /api/v1/saccos/:saccoId/finance/payouts/:payoutId/approve`; self-approval is rejected and the claim is atomic. Disbursement, approval, and reconciliation all require `finance.disburse` step-up.
- A booking can have at most one `PENDING` M-Pesa payment (enforced by a partial unique index). STK starts serialise on the booking row; an attempt older than five minutes is closed before a retry, and if M-Pesa later reports success for a closed attempt it is recorded as `RECONCILIATION_REQUIRED` instead of being credited.
- Ledger split lines are unique per `(payment, account type)`, so a replayed provider callback cannot double-credit an owner, a SACCO, or the platform.
- Counter cash walk-in sales post the same split as an M-Pesa sale (SACCO share, platform fee, owner share) at the moment the booking is confirmed, so the owner balance covers cash collected at the stage, not just M-Pesa.
- Paying a refund posts negative ledger rows for every split line on the refunded payment, proportional to the refunded amount. The reversal rows carry no `paymentId`, so the original accrual stays auditable and the one-line-per-payment index still holds; each is keyed by a deterministic `REFUND-REVERSAL-…` reference and the refund status is claimed conditionally, so a refund cannot be settled twice.
- Releasing a booking hold claims only a `HELD` booking. If a payment confirmation wins the race, the cancel returns `409 BOOKING_STATUS_CONFLICT` instead of cancelling a paid seat without a refund.
- In production the API refuses to start unless `MFA_REQUIRED_ROLES` includes `CREATOR` and `SACCO_ADMIN`. When `PAYOUT_MODE=live` it also requires all three payout limits to be set explicitly. A full production template is in [`deploy/env.production.example`](deploy/env.production.example).

### Rate limits, lockouts, and metrics

Rate-limit counters and failed-login lockouts live in PostgreSQL (`RateLimitBucket` and `AuthLockout`), so a restart, a second API instance, or a blue/green deploy cannot reset a client's budget or forget a lockout. Rows are keyed by SHA-256 digests: raw IP addresses and phone numbers are never stored. The login limiter, refresh, payment, booking, MFA, invite and global limiters each use their own scope, and five failed logins lock that IP/phone pair for 15 minutes. In development and test the scopes include the process ID, so repeated local runs do not exhaust a budget that persists in the development database; staging and production share one scope per limiter across instances.

Every response carries an `X-Request-Id` (accepted from the caller or generated) for log correlation. `GET /api/v1/metrics` exposes Prometheus text metrics: request counts by method/route template/status, a request-duration histogram, `matatu_db_up`, outbox backlog and outcome counters, and process uptime/memory. It is disabled (404) unless `METRICS_TOKEN` is set, and then requires `Authorization: Bearer <token>` with a constant-time comparison. [`docs/staging-https-runbook.md`](docs/staging-https-runbook.md) covers HTTPS, the reverse proxy, backups, metric scraping, smoke checks, and the pre-go-live security checklist; ready-to-adapt examples are in [`deploy/`](deploy/).

### Onboarding and staff roster

A platform creator can create a SACCO from the Creator console (**All businesses → Create a new SACCO**). `POST /api/v1/saccos` accepts the tenant name, registration, plan and the first administrator's phone and name. Creating the tenant also issues a one-time invite for that administrator; the tenant is deleted again if invite creation fails, so no half-provisioned SACCO is left behind.

Invite tokens are 16 Crockford-base32 characters grouped as `XXXX-XXXX-XXXX-XXXX`. Only a SHA-256 hash is stored, the phone number is encrypted at rest, the token expires after seven days, and the first successful activation claims it atomically, so replay fails. Staff activate invites from the SACCO Admin sign-in screen; drivers can also activate from the Driver app. When Africa's Talking credentials are configured the code is queued for SMS; otherwise the console shows the code once for the administrator to share directly, and invite codes are never written to audit metadata or logs.

`GET /api/v1/saccos/:saccoId/staff` lists the roster. SACCO admins (and creators) issue, revoke and manage invites with `POST`/`DELETE /api/v1/saccos/:saccoId/staff/invites`, and change membership with `PATCH /api/v1/saccos/:saccoId/staff/:userId` (`ACTIVE`, `SUSPENDED`, `REMOVED`). Safeguards: administrators cannot suspend or remove themselves, creators cannot be modified from a tenant, the last active administrator cannot be suspended or removed, a driver with active trips cannot be suspended, and removing a driver clears that SACCO's vehicle assignments. A phone number already registered with a different platform role is rejected rather than silently re-scoped. Vehicle assignment uses `POST`/`DELETE /api/v1/saccos/:saccoId/vehicles/:vehicleId/drivers[/:driverId]`. All of these actions are tenant-scoped and audited.

### Trip cancellation

A dispatcher, administrator, or the assigned driver cancels a `SCHEDULED` or `BOARDING` trip with `PATCH /api/v1/saccos/:saccoId/trips/:tripId/status` (`{"status":"CANCELLED"}`), or from **Scheduled trips → Cancel trip** in the Admin console. Cancelling is a financial event, not only a status change: unpaid holds on the trip become `EXPIRED` so no seat is sold on a bus that will not run, active boarding passes are revoked, and every confirmed passenger receives a full-fare refund request in `REQUESTED` state — the existing policy for an operator cancellation — which still needs approval and payment in **Refund review**. Passengers and the assigned driver are told through the same durable, encrypted SMS outbox as ticket and assignment messages. A passenger who has already boarded is left unchanged and counted for manual follow-up instead of being refunded automatically, and a booking with an open refund is not refunded twice. The response carries `expiredHolds`, `refundsRequested`, `refundAmountMinor`, `currency`, `boardedBookingsNeedingFollowUp`, and `passengersNotified`; the action is audited as `TRIP_CANCELLED`, and cancelling an already-cancelled trip is rejected.

### Per-SACCO M-Pesa and daily settlement

Each SACCO connects its own Daraja application, so collections and payouts settle into the tenant that owns the short code. A SACCO administrator opens **M-Pesa setup** in the Admin console and enters the environment, short code and code type (`PAYBILL` or `TILL`), consumer key and secret, passkey, and optionally the B2C initiator name and encrypted security credential. Saving requires `payments.credentials.manage` step-up and the premium `finance_ledger_payouts` entitlement.

- Credentials are AES-256-GCM encrypted at rest and are write-only over the API: reads return a masked summary with presence flags and the callback URLs, never the values. The callback token is shown once when the account is created and stays stable across edits.
- In the Admin console the credential form stays collapsed behind **Add/Replace Daraja credentials**, so saved secrets are never rendered back into the page or restored by the browser. Callback URLs display `token=••••••••` until **Show full URLs** is used; **Copy** always writes the full URL with its secret token.
- The API issues five callback URLs per SACCO (`stk`, `c2b/validation`, `c2b/confirmation`, `b2c/result`, `b2c/timeout`) built from `PUBLIC_API_BASE_URL`, each carrying that SACCO's own query token. Daraja cannot send custom headers, so the token must be in the registered URL; treat the URL and proxy access logs as secret material. The API's own request log records only the path, never the query string, so the token does not reach application logs. **Register C2B URLs** calls Daraja's `registerurl`; **Rotate** invalidates the previous token immediately and requires re-registering.
- A callback is authorised only by the token of the SACCO in its URL. A leaked platform token cannot confirm another tenant's bookings, and C2B confirmation matches bookings inside the callback's SACCO only. One short code can belong to one SACCO; a second claim is rejected with `409`.
- **Disable** keeps the account for audit but refuses new STK, C2B registration, and payouts; settlements already in flight still complete.
- The settlement statement (`GET /api/v1/saccos/:saccoId/payments/mpesa/reconciliation?days=7`, 1–31 days) groups verified, pending, failed, refunded and cash collections plus payouts into East Africa Time days, lists ledger accruals per account type, and surfaces open exceptions — unmatched or reconciliation-required events and payouts awaiting settlement — for operator follow-up. The same statement is rendered in the Admin console.
- A platform-wide Daraja account remains available as a development convenience only. In production every SACCO must connect its own account; the platform fallback is never used and `PUBLIC_API_BASE_URL` must be HTTPS. See [`docs/mpesa-sandbox-go-live.md`](docs/mpesa-sandbox-go-live.md).

### Notification delivery

Ticket confirmations, staff invites and driver trip assignments are not sent inline. `enqueueSms` writes an `OutboxMessage` row with the recipient and body AES-256-GCM encrypted, and the request returns as soon as the row is committed. A worker started with the API claims due rows using `SELECT … FOR UPDATE SKIP LOCKED`, sends them with a 10-second provider timeout, and marks them `SENT`. Failures retry with exponential backoff (30 s, 2 min, 10 min, 1 h) and become `FAILED` after five attempts. Delivery is at-least-once: a crash between claim and send re-delivers after the 60-second claim lease. Ticket SMS use the payment id as a dedupe key, invite SMS use the invite id, trip assignments use the trip id, and cancellation notices use the booking id (passengers) or trip id (driver), so a retried callback or a duplicate submit cannot queue a second copy. Scheduling a trip queues the assigned driver an SMS with the SACCO, route, vehicle and Nairobi departure time; the trip is created even if that notification fails, and the driver app shows the same assignment on its next refresh. Phone numbers, message bodies, and invite codes are never logged.

The queue is observable through `matatu_outbox_sms_total{outcome}`, `matatu_outbox_pending`, and `matatu_outbox_oldest_pending_seconds`. When Africa's Talking is not configured the worker leaves rows queued instead of burning attempts, so the backlog gauges are the signal that SMS delivery needs configuration.

### Background jobs

The API process runs four workers: expired booking holds (30 s), SMS outbox delivery (10 s), a settlement sweep (5 min), and retention maintenance (6 h). Every job is safe to run on more than one API instance: outbox rows are claimed with `SKIP LOCKED`, and the sweeps use conditional updates so only one worker can transition a row.

- **Settlement sweep.** An M-Pesa STK payment that receives no callback within 15 minutes is closed as `FAILED` and gets a `STALE_PAYMENT_CLOSED` payment event; a later success callback for that attempt is recorded as `RECONCILIATION_REQUIRED` rather than credited. A live payout that Daraja accepted but never answered within 15 minutes becomes `RECONCILIATION_REQUIRED`; it is never retried automatically and never posts a ledger entry until an operator reconciles it. Payouts still waiting for a second administrator's approval are left untouched.
- **Maintenance.** Expired or revoked sessions older than 7 days, step-up grants expired for more than 24 hours, expired rate-limit buckets, lockouts inactive for 7 days, and delivered or permanently failed outbox rows older than 30 days are deleted. Audit events, payment events, ledger entries, payouts, and reconciliation evidence are never pruned.
- **Metrics.** `matatu_jobs_runs_total{job,outcome}`, `matatu_jobs_last_success_timestamp_seconds{job}`, `matatu_stale_payments_closed_total`, `matatu_stale_payouts_flagged_total`, and `matatu_maintenance_deleted_total{table}`. Alert when the last successful `settlement_sweep` is older than 15 minutes, or when stale payouts are flagged at all.

### Privacy and passenger data rights

Passengers can download everything the platform holds about them and delete their account from **Privacy & my data** in the passenger app. `GET /api/v1/me/data-export` returns the caller's profile, bookings, payments, refunds, ratings, incident reports and session metadata with no hashes, tokens or provider secrets; `POST /api/v1/me/erasure` requires the password and a typed `DELETE`, refuses while a hold, payment, refund or active trip is unsettled, then anonymises the profile, clears payment phone numbers and rating comments, deletes queued ticket SMS and revokes every session. Bookings, payments and ledger entries are retained as financial records. Both actions are tenant-safe, rate-limited and audited without personal data. Phone numbers in `User`, `Payment` and `Payout` are AES-256-GCM encrypted at rest, and every route is covered by the authorization proof in `backend/src/tests/routeAuth.test.ts`. The data inventory, lawful bases, retention windows, breach procedure and the organisational items still required (ODPC registration, processor agreements, DPIA, key rotation) are in [`docs/data-protection.md`](docs/data-protection.md).

### Deployment and backups

`corepack pnpm db:deploy` applies checked-in migrations, and CI fails when `prisma/schema.prisma` and the migrations disagree (`prisma migrate diff --exit-code` after deploying). The API bounds request, header, and keep-alive timeouts and drains workers, sockets, and Prisma within a 20-second shutdown deadline; an unhandled rejection or uncaught exception triggers the same drain and a non-zero exit so systemd restarts a clean process. [`scripts/backup-db.sh`](scripts/backup-db.sh) writes a custom-format dump with a SHA-256 sidecar and prunes old copies, and [`scripts/restore-db.sh`](scripts/restore-db.sh) verifies the checksum and requires an explicit `--yes` because it drops target objects. [`docs/staging-https-runbook.md`](docs/staging-https-runbook.md) covers cron, log rotation, alerts, and restore drills. [`docs/server-deploy.md`](docs/server-deploy.md) describes the one-command path: `scripts/server-provision.sh` sets up Caddy, systemd and Node on a fresh server, and `scripts/deploy.sh` builds, publishes, migrates, health-checks and rolls back on failure.

## Payment and production limits

- M-Pesa STK requires a SACCO with an active Daraja account and a publicly reachable callback URL. In production `PUBLIC_API_BASE_URL` is required and must use HTTPS; callback URLs are issued per SACCO with its own token. Daraja cannot send custom headers, so the token is carried as a query parameter; the app also accepts a Bearer header or `x-callback-token` for manual tests.
- Provider callbacks are validated and settlement is idempotent. Payment events that cannot be matched to a booking are retained as `UNMATCHED_REFERENCE` for operator follow-up.
- M-Pesa B2C payouts are implemented behind `PAYOUT_MODE`: `disabled` rejects payout requests, `simulated` is development-only and never sends money or writes a ledger entry, and `live` pays out through the SACCO's own Daraja account, which must include a B2C initiator name and security credential. A live payout is refused when the tenant account cannot pay out. Live payouts settle only from the provider callback or an operator reconciliation; an unknown submission outcome is held as `RECONCILIATION_REQUIRED` and is never retried automatically. Caps, the owner-balance reservation, and two-administrator approval are described under [Real-money controls](#real-money-controls).
- Session refresh executes against a database session row and is bounded by `SESSION_ABSOLUTE_HOURS` (default 168 hours). When the absolute lifetime is reached the session is revoked and the client must sign in again.
- Login lockout state and API rate-limit counters are stored in PostgreSQL and shared by every instance, so a restart or a second replica cannot reset a client's budget. No external store is required for horizontal scaling.
- Socket.IO trip subscriptions authorize Creator, SACCO members, assigned drivers, and Passenger subscriptions to in-transit trips. Browser dashboards render Leaflet maps, with periodic API snapshots as a fallback; no GPS data is fabricated. The fleet radar includes driver contact details and is restricted to Creator, SACCO admin, and dispatcher roles.
- Database-backed integration tests cover tenant isolation, authentication/session behavior, MFA enrollment/challenge/step-up and recovery-code issuance/rotation/consumption, STK and C2B callbacks, C2B validation, B2C payout settlement/timeout/reconciliation, payout caps/balance reservation/dual approval, one-pending-payment and ledger idempotency, late-success reconciliation, and the fleet radar role boundary. GitHub Actions runs install, Prisma generate, `migrate deploy` against a PostgreSQL service, typecheck, tests, and build. Production Daraja verification and staging exercises still require manual validation.
