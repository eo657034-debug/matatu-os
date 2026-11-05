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
- Durable M-Pesa B2C payouts: `PAYOUT_MODE` controls whether payouts are disabled, simulated for development, or live; live payouts settle only from the signed provider result/timeout callback or an explicit operator reconciliation.
- Audit events for authentication, bookings, trips, fleet/route/fare changes, incidents, payment verification, and payout lifecycle transitions.
- Health/readiness endpoints, request validation, HTTP security headers, structured logging, CORS allow-listing, and route-specific rate limits.

The admin overview currently reports registered/active vehicles, active routes, current active trips, and total fleet capacity. It does not yet provide the complete daily operational KPI suite, route analytics, or report export. The finance ledger presents recorded account totals, settled payout totals, and entries; it is not a verified daily collections report.

## Local setup

1. Install Node.js 22+ and pnpm 10+.
2. Copy `.env.example` to `.env`. Set a private, unique 32+ character `JWT_SECRET` and a private `DEV_SEED_PASSWORD` of at least 16 characters. Keep `.env` local and never commit it. The example ships with `PAYOUT_MODE=simulated`; switch it to `disabled` or `live` deliberately.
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

The API is available at `http://127.0.0.1:8080` and the role-based app namespaces are exposed as `/api/creator`, `/api/admin`, `/api/driver`, and `/api/passenger` in addition to the stable `/api/v1` routes. Development mode permits the local browser apps and the legacy loopback test ports for compatibility while the deployment configuration remains locked to `WEB_ORIGIN`.

### Installable browser and Windows apps

Each browser dashboard is an installable PWA with its own name, icon, and standalone window. Start the local apps with `pnpm dev:all`, then open each URL above in Microsoft Edge and choose **Settings and more → Apps → Install this site as an app**. Repeat for each dashboard to add four separate apps to Windows.

To open all four dashboards in Edge app windows, run:

```powershell
corepack pnpm apps:desktop
```

This command starts the local services if they are not already responding, then opens the four dashboard windows. It requires Microsoft Edge and the local PostgreSQL database/configuration. These PWAs are online-only: they do not cache authenticated pages or operational data, and the local API and database must be available.

### Open the apps from a phone, tablet, or another computer

In development the four apps bind to `0.0.0.0` and derive the API host from the page URL, so any device on the same Wi-Fi can use them. Find this computer's LAN address with `ipconfig` (for example `192.168.1.6`) and open:

| App | LAN URL |
|---|---|
| Platform creator | `http://<lan-ip>:3000` |
| SACCO admin | `http://<lan-ip>:3001` |
| Driver | `http://<lan-ip>:3002` |
| Passenger | `http://<lan-ip>:3003` |

The API is at `http://<lan-ip>:8080`. Development CORS accepts private network origins (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, any port); production still requires the exact `WEB_ORIGIN`.

Each device signs in separately — sessions live in that browser's `sessionStorage`. Windows Firewall may ask to allow Node.js on first inbound access. Plain HTTP is enough to browse and log in, but browser geolocation and PWA installation require a secure context, so driver GPS and "Install this site as an app" need HTTPS (or `localhost`) on phones and tablets.

### Native driver app

The Expo driver app is started separately from the browser apps:

```powershell
corepack pnpm --filter @matatu/driver-native start
```

Set `EXPO_PUBLIC_API_URL` to the API's LAN address when using a physical device; Android emulators default to `http://10.0.2.2:8080`. The app stores its login token with Expo SecureStore and requests foreground/background location permissions when starting a trip. Background GPS behavior must be tested on a physical device; browser GPS behavior is separate.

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

`pnpm test` runs unit tests and database-backed integration tests. Integration tests skip automatically when the configured database is unreachable, so point `DATABASE_URL` at a disposable database and apply migrations first. `.github/workflows/ci.yml` runs the same checks against a PostgreSQL service.

## API and database

The stable API is mounted at `/api/v1`; the same role-oriented route groups are also mounted under `/api/creator`, `/api/admin`, `/api/driver`, and `/api/passenger`. The route groups cover health, authentication, SACCOs, fleet, discovery, routes/fares, trips/tracking, bookings/payments, finance, and incidents. Route-level authorization—not the frontend namespace—determines access.

The Prisma schema and checked-in migrations are under `prisma/`. The repository cannot establish whether a particular database has applied them. Before changing any non-disposable database, inspect its state with `pnpm exec prisma migrate status --schema prisma/schema.prisma` and review the migration SQL. Do not reset or seed a shared/production database.

The browser maps use Leaflet with configurable tile sources. Leave `VITE_MAP_TILE_URL` and `VITE_MAP_TILE_ATTRIBUTION` blank locally to use OpenStreetMap's public tiles (with visible attribution); production deployments must set both to a licensed tile service appropriate to their usage and terms. Passenger location access is authenticated and limited to in-transit trips; the response excludes driver contact details. GPS markers are driver-reported, and positions older than 90 seconds are stale—not a route trace or ETA.

## Payment and production limits

- M-Pesa STK requires Daraja credentials and a publicly reachable callback URL. Production configuration additionally requires HTTPS, production Daraja mode, and `MPESA_CALLBACK_TOKEN`. The provider's support for the configured callback-authentication header has not been verified end to end; use a trusted callback ingress if necessary.
- Provider callbacks are validated and settlement is idempotent. Payment events that cannot be matched to a booking are retained as `UNMATCHED_REFERENCE` for operator follow-up.
- M-Pesa B2C payouts are implemented behind `PAYOUT_MODE`: `disabled` rejects payout requests, `simulated` is development-only and never sends money or writes a ledger entry, and `live` requires B2C credentials plus HTTPS result/timeout URLs. Live payouts settle only from the provider callback or an operator reconciliation; an unknown submission outcome is held as `RECONCILIATION_REQUIRED` and is never retried automatically.
- Session refresh executes against a database session row and is bounded by `SESSION_ABSOLUTE_HOURS` (default 168 hours). When the absolute lifetime is reached the session is revoked and the client must sign in again.
- Login lockout state and API rate-limit counters are process-local. Multiple production API replicas need shared rate-limit/lockout storage (for example Redis) before horizontal scaling.
- Socket.IO trip subscriptions authorize Creator, SACCO members, assigned drivers, and Passenger subscriptions to in-transit trips. Browser dashboards render Leaflet maps, with periodic API snapshots as a fallback; no GPS data is fabricated. The fleet radar includes driver contact details and is restricted to Creator, SACCO admin, and dispatcher roles.
- Database-backed integration tests cover tenant isolation, authentication/session behavior, STK and C2B callbacks, C2B validation, B2C payout settlement/timeout/reconciliation, and the fleet radar role boundary. GitHub Actions runs install, Prisma generate, `migrate deploy` against a PostgreSQL service, typecheck, tests, and build. Production Daraja verification and staging exercises still require manual validation.
