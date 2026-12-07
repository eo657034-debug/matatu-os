# Render migration dependency and deployment map

## Status

Repository and infrastructure discovery is complete. This document records the
current state before application or deployment configuration changes. No Render
service, database, deployment, migration, or cutover was performed during
discovery.

## Existing application topology

| Component | Current implementation | Render target |
|---|---|---|
| Creator | React/Vite browser application in `apps/creator`; currently built for `/creator/` | Static Site with a root base path and API URL set at build time |
| SACCO Admin | React/Vite browser application in `apps/admin`; currently built for `/admin/` | Static Site with a root base path and API URL set at build time |
| Driver/Crew | React/Vite browser application in `apps/driver`; currently built for `/driver/` | Static Site with a root base path and API URL set at build time |
| Passenger / Matatu GO | React/Vite browser application in `apps/passenger`; currently built for `/ride/` | Static Site with a root base path and API URL set at build time |
| Native Driver | Separate Expo application in `apps/driver-native` | Mobile distribution, not a Render static site; requires a production API origin |
| API | Unified Express/Prisma API in `backend`, with Socket.IO on the HTTP server | One Render Web Service bound to `0.0.0.0:$PORT` |
| Database | PostgreSQL accessed through Prisma; the inspected local WSL source database is `matatu_os_wsl` | Render Managed PostgreSQL, private connection path, restricted public access |
| Background work | Hold expiration, SMS outbox, payment/payout settlement, maintenance/retention, subscription and fleet-snapshot jobs currently start with the API | Free preview co-hosts scheduled jobs in the API; no free Background Worker is available |
| User files | Initial repository search found no server-side upload or persistent local-upload dependency; browser preferences/session state and offline GPS use browser storage | No object store migration identified yet; re-check if upload features are added or discovered during implementation |
| Payments | Daraja STK/C2B/B2C, callback, and reconciliation paths exist in the backend | Keep production money movement disabled until real credentials, provider approval, public callback validation, and sandbox lifecycle verification |

## Runtime and network dependencies

- API readiness endpoints are `/api/v1/health/live` and
  `/api/v1/health/ready`.
- API configuration currently accepts a configured port and bind host. Render
  must supply its assigned `PORT` and a public bind host (`0.0.0.0`).
- HTTP CORS and Socket.IO origin checks use `WEB_ORIGIN` and
  `ADDITIONAL_WEB_ORIGINS`. The four deployed static-site origins must be
  configured consistently in both paths.
- Browser clients currently have a host/port fallback to `:8080` when
  `VITE_API_URL` is unset. The native Driver fallback is `10.0.2.2:8080`.
  Production builds must receive the public HTTPS API origin explicitly.
- Assistant loopback self-calls to `127.0.0.1:$PORT` are intentional internal
  API calls and must remain loopback-local; they are not public API origins.
- Daraja callbacks require a public HTTPS API base and remain gated on provider
  credentials and callback registration.

## Source database and migration integrity

The inspected local WSL database contains 11 users (8 passengers, 2 SACCO
admins, 1 Creator), 2 SACCOs, 3 vehicles, and 1 route. It contains no driver,
trip, booking, or payment rows. Aggregate name classification found zero
test-like user names and one of the two SACCO names matching a test/demo/mock/
seed pattern. Do not transfer that SACCO or any other source row until its
legitimacy is established; no records were displayed or migrated.

The source Prisma ledger has 47 rows, 45 distinct migration names, and no
unfinished migration. The latest repository migration appears three times in
the ledger. The repository has 29 migration directories, but:

- 18 migrations recorded in the source database are absent from this checkout.
- Two migrations in this checkout are absent from the source database:
  `20261118120000_admin_access_onboarding` and
  `20261204110000_admin_activation_delivery`.
- The source ledger instead contains
  `20261204123000_admin_activation_delivery`, which is not the same migration
  identifier as the repository directory.

The 18 database-only migration identifiers are:

```text
20261119120000_financial_disputes
20261121110000_passenger_self_registration
20261122000500_staff_email_recovery
20261122082000_single_creator_account
20261125120000_payout_submission_claim
20261126120000_stk_submission_claims
20261126160000_admin_access_requests
20261126180000_user_disabled_at
20261126200000_cash_custody
20261127100000_admin_access_status_values
20261127100001_admin_access_verification_notifications
20261128120000_premium_bank_transfer
20261204123000_admin_activation_delivery
20261205110000_admin_sacco_applications
20261205170000_global_admin_accounts
20261205180000_password_recovery
20261205190000_live_global_admin_accounts
20261206075600_admin_sacco_application_details
```

This is unresolved migration-history divergence, not permission to repair the
ledger, reset either database, or run `prisma migrate deploy`. Compare the
actual schema and recover/review the missing migration definitions before
creating the target schema or transferring data. Take and verify a source
backup before any eventual data migration.

## Render and Git discovery

- Render CLI authentication is available for one workspace. Its inventory
  contains no Matatu-named service and no Matatu-named managed database. No
  Render resource was created or changed.
- The previous paid Blueprint validation returned `need_payment_info` for the
  API, worker, and PostgreSQL resources; no service was provisioned. The
  Blueprint is now being changed to free-only preview resources. The source
  checkout also has no configured Git remote or upstream branch, and local
  project metadata plus the authenticated account's repository listing did not
  identify a Matatu GitHub repository.
  A Git-backed deployment cannot be linked safely until the canonical
  repository and production branch are established.
- No production secrets, database URLs, or provider credentials were read into
  this map or changed.

## Free Render preview topology and limits

`render.yaml` describes four free Static Sites, one free API Web Service, and
one private free PostgreSQL database in Frankfurt. The API runs scheduled jobs
itself (`RUN_BACKGROUND_JOBS=true`) because Render does not offer a free
Background Worker. Static Sites receive only public build-time values such as
`VITE_API_URL`; the API receives its database and signing secrets through
Render-managed environment configuration. The database uses the private
connection string and an empty public IP allowlist.

**This is a disposable preview, not production hosting.** Render documents
that free web services spin down after 15 minutes without inbound traffic and
take about a minute to start again; scheduled work stops during spin-down.
Free Postgres is limited to 1 GB, expires 30 days after creation, has no
backups, and is deleted after its 14-day post-expiry grace period unless
upgraded. Free web services can also restart at any time. Do not transfer real
SACCO, passenger, payment, or operational data to this database and do not cut
users over to these URLs.

Render's official limitations are documented at
https://render.com/docs/free. Add a paid worker/database or another durable
hosting plan before production use. The separate worker entry point remains
available for a future paid deployment; it is not included in the free
Blueprint.

The Blueprint deliberately has no automatic migration command yet. Add a
reviewed pre-deploy migration only after the missing migration definitions,
duplicate ledger rows, and actual schema have been reconciled. A deploy from
the current unresolved history is not safe.

## Deployment and acceptance gates

1. Identify the canonical GitHub repository and production branch; do not
   deploy an unreviewed worktree snapshot or push unrelated dirty files.
2. Reconcile the 18 missing and two repository-only migration definitions,
   duplicate ledger row(s), and actual schema drift without resetting data.
3. Back up the source database, classify the test-like SACCO, then perform a
   controlled transfer with row-count and foreign-key validation.
4. Treat free Render only as a disposable preview. Production requires durable
   database storage, backups/restore, always-on API and worker capacity, and
   must not use the expiring free database.
5. Build and verify all four browser applications and API/worker separation;
   verify authentication, tenant isolation, approval, GPS, booking, and
   real-time reconnection against staging data.
6. Verify Daraja Sandbox only with approved sandbox credentials. Keep live
   payments and payouts disabled until Safaricom production requirements are
   met.
7. Test external HTTPS access, managed database recovery/restore, service
   restart behavior, and mobile-network access before cutover. Retain the local
   system as a recovery reference until acceptance passes.
8. Select a production-appropriate licensed map tile provider and configure
    its public tile URL/attribution before expecting high-volume live maps;
    public OpenStreetMap tiles are for development/light use.
