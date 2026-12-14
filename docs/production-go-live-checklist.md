# Production go-live checklist

This is the next operational procedure to move Matatu OS from a validated codebase to a real production deployment.

## API OTP route deployment check

The repository API mounts OTP registration at `POST /api/v1/auth/passenger/register/code`
and `POST /api/v1/auth/admin/register/code`, with completion at
`POST /api/v1/auth/passenger/register` and `POST /api/v1/auth/admin/register`.
The browser Admin and Passenger apps call those routes. A live deployment that answers
404 to them is running an older API build or an obsolete router/base-path configuration;
confirm that the deployed API is from this revision and has been rebuilt/restarted after
migrations. Do not add the removed legacy `/api/v1/auth/register` route to production:
it would bypass the OTP and create a success-shaped account-registration path that is not
implemented by the current public API.

## 1. Production environment lock

- Set `NODE_ENV=production` on the API host.
- Do not run with demo defaults or placeholder secrets.
- Use a dedicated PostgreSQL database and apply migrations with `pnpm db:deploy`.
- Render the production API env from `deploy/env.production.example` into a secret manager or `0600` file on the host. Production ignores any `.env` left in the checkout, so every value must come from the service environment.
- Keep `JWT_SECRET`, `FIELD_ENCRYPTION_KEY`, and `METRICS_TOKEN` unique and private.
- Leave `HOST` unset so the API binds `127.0.0.1` behind the TLS proxy. Only set `HOST=0.0.0.0` for a separate ingress that reaches the process directly, with the port firewalled to it.

## 2. Required secrets and origins

- Set `WEB_ORIGIN` to the exact production admin origin.
- Set `ADDITIONAL_WEB_ORIGINS` to the exact creator, driver, and passenger origins.
- Set `PUBLIC_API_BASE_URL` to the HTTPS public API origin that Daraja can reach.
- Set `CREATOR_OWNER_PHONE` to the platform owner's Kenyan phone number; production startup fails without it.
- Configure `AT_API_KEY` and `AT_USERNAME` for Africa's Talking (`AT_SENDER_ID` is optional). Admin and Passenger OTP signup fail closed with `503` until SMS is configured; verify delivery to real phones before launch.
- Set `TRUST_PROXY` explicitly: `true` means exactly one trusted hop (the reference Caddy deployment), a number sets an explicit hop count, and `false` is only for clients connecting directly. Production startup fails when it is unset, and the API normalises `true` to one hop so a spoofed `X-Forwarded-For` cannot escape per-IP rate limits.
- Ensure `MFA_REQUIRED_ROLES=CREATOR,SACCO_ADMIN`.
- Ensure Creator and Admin accounts have enrolled authenticators and can complete step-up before enabling those roles.
- Leave `AI_PROVIDER=none` unless the in-app assistant is wanted; if it is, set
  `AI_API_KEY` and `AI_MODEL`, keep `AI_DAILY_MESSAGES` sane, and walk the checks in
  `docs/assistant.md` (reads, a payout card, and the authenticator refusal).
- Set `PAYOUT_MODE=disabled` until the live payout path is validated.
- The current Render Blueprint uses Free API and PostgreSQL plans; they can spin down and cause cold starts. Choose and approve a suitable paid plan before promising production availability.
- Set `SUBSCRIPTION_CALLBACK_URL` to the public HTTPS subscription callback (or rely on `PUBLIC_API_BASE_URL`) and give it a `SUBSCRIPTION_CALLBACK_TOKEN` (or keep `MPESA_CALLBACK_TOKEN`). A distinct token is recommended. See `docs/subscriptions.md`.

## 3. Payment readiness

- Connect each SACCO to its own Daraja account in the Admin console.
- Validate callback registration on the public HTTPS origin.
- Confirm STK and C2B callback URLs are reachable and the token is correct.
- Run staging callbacks with real provider credentials before moving to production.
- Premium subscription billing *always* uses the platform `MPESA_*` account, so that set is required whenever Premium is sold: consumer key/secret, short code, passkey, and a complete callback URL. A partial set fails startup; an empty set leaves subscription checkout returning `503`. Tenant payments never use it.
- Before enabling Premium sales, confirm the platform short code can receive STK, `SUBSCRIPTION_CALLBACK_URL` is reachable, and one test payment activates and expires correctly. See `docs/subscriptions.md`.
- Stale STK attempts are reconciled before closing: the settlement and subscription sweeps query Daraja and only close cleanly on a terminal failure. A success, a live prompt, or an unreadable answer is flagged `RECONCILIATION_REQUIRED`; check the `matatu_stale_payments_reconciliation_total` series from the loopback Prometheus scrape (`127.0.0.1:8080/api/v1/metrics`; the path is 404 from the internet) and reconcile any hits against the M-Pesa statement before the next payout run.

## 4. Operational controls

- Verify the API is served only behind a TLS proxy.
- Confirm firewall rules allow only the proxy and required admin/admin-side ingress.
- Ensure the monitoring and metrics endpoint is token-protected.
- Provider (Daraja) callbacks bypass the per-client global budget and use a dedicated 3000/min limiter per source address; alert if the callback routes start returning 429, since that means settlements are being dropped at the edge.
- Set log retention, backup rotation, and restore drill schedule.
- Confirm PostgreSQL backups are running and checksum-verified.

## 5. Runtime verification

- Run:
  - `corepack pnpm typecheck`
  - `corepack pnpm test`
  - `corepack pnpm build`
  - `corepack pnpm audit --prod --audit-level high`
- Verify the API starts cleanly with the production config.
- Run `corepack pnpm rehearse:production` locally: it builds the API and all four bundles, applies migrations to a throwaway database, starts the API with `NODE_ENV=production` behind a local TLS proxy, and checks headers, CORS, login/refresh, metrics auth, callback auth, and the PWA shells. It never touches `DATABASE_URL` data and drops its own database afterwards.
- Check `/api/v1/health/live` and `/api/v1/health/ready`.
- Validate login, refresh, booking, and payment flows with a real staging or production-like tenant.
- Exercise Admin OTP signup, Creator approval, Admin sign-in, and Passenger OTP signup with real test phones and the production SMS provider.
- Verify the driver GPS route on a physical device before rollout.

## 6. Deployment cutover gate

Only proceed to live traffic when all of the following are true:

- production secrets are populated and non-placeholder
- HTTPS and exact allowed origins are configured
- Creator owner and SMS provider settings are present; test messages are delivered
- MFA enforcement is enabled
- payment callbacks are verified in staging
- database migrations are applied and the database is backed up
- the Render service plan meets the agreed availability and cost requirements
- the app builds and the API starts cleanly

This checklist reflects the current repository hardening rules and is the operational next step before real-world deployment.

For the Admin request, Creator approval, activation, sign-in and password-recovery workflow, see [SACCO Admin access and recovery](admin-access.md).
