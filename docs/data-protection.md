# Data protection and security controls

This document describes what Matatu OS collects, why it holds it, how it is
protected, how long it is kept, and how a passenger exercises their rights. It
is written against the Kenya Data Protection Act, 2019 (DPA) and is the basis
for the privacy notice shown to passengers and for the operator's ODPC
registration file.

Status: controls below are implemented in this repository unless marked
**Open**. Open items are organisational or infrastructure work that code cannot
complete, and they are listed again at the end.

---

## 1. Roles

| Party | Role under the DPA | Scope |
| --- | --- | --- |
| SACCO (matatu operator) | Data controller for its trips, fares, passengers, staff and money | Data about its own operation |
| Vehicle owner / driver | Data subject or controller for their own payout details | Their own account |
| Matatu OS (platform) | Processor for SACCO data; controller for platform accounts, security logs and its own operations | The service itself |
| Safaricom Daraja | Payment processor for M-Pesa collections and payouts | Payment rails |
| Africa's Talking | SMS processor for ticket and invite messages | Message delivery |
| Hosting / database provider | Infrastructure processor | Encrypted storage and backups |

The SACCO-facing contract must name Matatu OS as a processor and require the
SACCO to have a lawful basis for the passenger data it asks the platform to
process. Each processor must be covered by a written agreement (**Open**).

## 2. Data inventory

| Data | Where it lives | Why | Sensitivity |
| --- | --- | --- | --- |
| Phone number | `User.phone` (AES-256-GCM envelope), `User.phoneHash` (HMAC blind index) | Sign-in, contact, ticket lookup | Personal identifier |
| Display name | `User.displayName` | Greeting, staff roster, passenger list | Personal |
| Password | `User.passwordHash` (scrypt, per-row salt) | Authentication | Secret (one-way) |
| Session tokens | `Session.tokenHash`, `prevTokenHash` (SHA-256) | Session continuity and refresh-race detection | Secret (hash only) |
| MFA secret and recovery codes | `MfaFactor.secretEnc` (encrypted), `MfaRecoveryCode` (hashed) | Two-factor authentication for staff | Secret |
| Staff invite | `StaffInvite.phoneEnc` (encrypted), `phoneHash`, `tokenHash` | Onboarding staff without sending credentials | Secret |
| Booking and seat | `Booking`, `SeatAssignment`, `BoardingPass` | Travel contract, passenger manifest | Personal + financial |
| Payment | `Payment` (phone encrypted, M-Pesa receipt), `PaymentEvent`, `FinancialLedgerEntry`, `Refund` | Collecting and reconciling money | Financial |
| Payout | `Payout` (phone encrypted), ledger entries | Paying owners and SACCOs | Financial |
| Driver rating | `DriverRating` (stars, optional comment) | Service quality | Personal opinion |
| Incident report | `IncidentReport` (description, optional latitude/longitude) | Safety response | Sensitive context |
| Vehicle GPS | `TripLocation` | Live tracking and ETA | Vehicle/driver location |
| SACCO M-Pesa credentials | `SaccoMpesaAccount.*Enc` (encrypted), `callbackTokenHash` | Per-tenant Daraja account | Secret |
| SMS queue | `OutboxMessage.recipientEnc`, `payloadEnc` (encrypted) | Durable ticket/invite delivery | Personal + secret |
| Security counters | `RateLimitBucket`, `AuthLockout` (SHA-256 keys) | Brute-force protection | Pseudonymous |
| Audit trail | `AuditEvent` | Accountability for money and access | Pseudonymous |

Deliberately not collected: national ID or passport, card numbers or CVVs,
bank statements, passenger GPS, contacts, marketing profiles, and third-party
analytics or advertising identifiers. The platform never stores an M-Pesa PIN.

## 3. Lawful basis

- **Contract** — account, booking, fare, payment, refund and boarding data for
  the trip the passenger requested.
- **Legal obligation** — financial records (payments, refunds, ledger, payouts)
  retained for accounting, tax and dispute duties.
- **Legitimate interests** — fraud and abuse prevention, rate limiting,
  audit trails, incident investigation, service security.
- **Consent** — only where a SACCO chooses to send optional messages; there is
  no marketing feature today, so no consent flags are stored.

Vehicle GPS is operational data about the SACCO's vehicle, not the passenger's
device. Passengers are not tracked.

## 4. Protection at rest and in transit

- **Field encryption.** Phone numbers in `User`, `Payment` and `Payout` are
  AES-256-GCM envelopes (`v1:<iv>.<tag>.<ciphertext>`). Keys are derived with
  HKDF-SHA256 from `FIELD_ENCRYPTION_KEY` into separate encryption and blind
  index keys, and each field family uses a distinct AAD context (`phone`,
  `mfa-secret`, `mpesa:consumerSecret`, …). A dumped table reveals ciphertext,
  not phone numbers; tampering fails authentication.
- **Blind index.** `User.phoneHash` is an HMAC-SHA256 of the canonicalised
  phone, so sign-in and duplicate-account checks work without a reverse index.
  Payment and payout rows are never looked up by phone, so they carry no index.
- **Legacy rows.** Encryption applies to every write made through the Prisma
  client. Rows written before this control shipped, or written by raw SQL, stay
  plaintext until rewritten; run the one-off re-encryption check before go-live
  (**Open**, see §11).
- **Secrets.** SACCO Daraja credentials, callback tokens, MFA secrets, invite
  numbers, and queued SMS recipients/bodies are encrypted with the same
  primitives. Refresh tokens, invite tokens, recovery codes and rate-limit keys
  are stored only as SHA-256 digests.
- **Write-only credentials.** The M-Pesa API returns masked summaries and
  presence flags; it never returns consumer secrets, passkeys, security
  credentials or callback tokens after creation. Callback tokens are shown once.
- **Transport.** Production refuses to start unless every configured browser
  origin (`WEB_ORIGIN`, `ADDITIONAL_WEB_ORIGINS`) and `PUBLIC_API_BASE_URL` is
  HTTPS. HSTS, CSP, `nosniff`, frame denial and a
  strict referrer policy are set on every response. The reverse-proxy/TLS
  arrangement is in `docs/staging-https-runbook.md`.
- **Backups.** `scripts/backup-db.sh` writes an encrypted-at-rest target of the
  operator's choosing plus a SHA-256 sidecar; restore requires an explicit
  `--yes`. Backups inherit the field encryption but the storage volume itself
  must be encrypted by the provider (**Open**: confirm provider settings).
- **Key management.** `FIELD_ENCRYPTION_KEY` and `JWT_SECRET` must be unique,
  non-placeholder secrets of at least 32 characters; production startup fails
  otherwise. Keys are environment secrets, never committed. **Open**: a
  rotation run-book and a re-encryption utility for `FIELD_ENCRYPTION_KEY`
  (rotating the key today requires decrypt-and-rewrite tooling that does not
  yet exist). JWT rotation is supported through `JWT_PREVIOUS_SECRETS`.

## 5. Access control and tenant isolation

- Every route is authenticated unless it is a deliberate public surface
  (health probes, discovery, auth login/refresh, invite acceptance, provider
  callbacks, metrics). `backend/src/tests/routeAuth.test.ts` scans every router
  registration and fails the build if a new route is added without
  `authenticate`, an approved alias, or an explicit allowlist entry with the
  control it must carry.
- Tenant data is scoped by `saccoId` from the authenticated membership, not
  from the request body. Role guards restrict creator, admin, dispatcher,
  conductor, driver and passenger surfaces.
- M-Pesa callbacks are authorised per SACCO by the token embedded in that
  SACCO's callback URL; a platform token cannot confirm another tenant's
  booking, and unmatched C2B references are retained inside the callback's
  SACCO only.
- Privileged money actions require step-up MFA; production startup requires
  `MFA_REQUIRED_ROLES` to include `CREATOR` and `SACCO_ADMIN`.
- Payment and refund writes are serialised on the booking row, limited to one
  pending attempt per booking, and ledger split lines are unique per payment and
  account type, so replay cannot double-credit.
- Login lockouts and rate-limit budgets are stored in PostgreSQL and keyed by
  digests, so a restart or a second instance cannot reset protection.
- Staff can audit who changed what through `AuditEvent`; payout approval is
  separated between requester and approver.

## 6. Retention

Implemented by the 6-hour maintenance job (`backend/src/jobs/maintenance.ts`):

| Data | Retention in code |
| --- | --- |
| Sessions (expired/revoked) | Deleted 7 days after expiry or revocation |
| Step-up grants | Deleted 24 hours after expiry |
| Rate-limit buckets | Deleted after the window resets |
| Login lockouts | Deleted 7 days after inactivity |
| Outbox SMS (sent/failed) | Deleted after 30 days; pending rows are kept and encrypted |
| Audit, payment events, ledger, payouts | **Never pruned automatically** |
| Bookings, payments, refunds | Kept with the financial record after erasure |
| Trip GPS, incident reports | Not pruned automatically |

The following policy decisions remain for the operator (**Open**):

1. A financial-record retention period (commonly **5–7 years** for tax and
   dispute purposes) and an archive/delete procedure. Do not enable pruning of
   these tables without an approved policy.
2. A GPS retention window (suggested 30–90 days) implemented as a maintenance
   rule, since `TripLocation` is currently unbounded.
3. A policy for incident reports, which can contain sensitive descriptions and
   coordinates.

## 7. Passenger rights

The passenger app exposes **Privacy & my data** (server routes under
`/api/v1/me`, also reachable under each role namespace):

- **Access / portability — `GET /api/v1/me/data-export`.** Returns the caller's
  profile, bookings with trips, payments, refunds, seats and boarding pass
  status, ratings, incident reports they filed, and session metadata. It is
  rate-limited, `Cache-Control: no-store`, and excludes password hashes, phone
  blind indexes, token hashes, SMS envelopes and M-Pesa secrets. The download is
  a JSON file named with the export date.
- **Erasure — `POST /api/v1/me/erasure`.** Requires the account password and a
  typed `DELETE`. It refuses while a seat hold, pending payment, open refund, or
  boarding/in-transit trip is live, because the manifest and money must settle
  first. On success it anonymises the profile (name replaced, phone replaced by
  a tombstone envelope, `phoneHash` cleared, password randomised), clears
  payment phone numbers and rating comments, deletes queued ticket SMS, revokes
  every session and deletes MFA factors, recovery codes and step-up grants.
  Bookings, payments, refunds and ledger entries are retained as financial
  records without the phone number.
- **Audit.** Export and erasure write `PASSENGER_DATA_EXPORTED`,
  `PASSENGER_ACCOUNT_ERASED` and `PASSENGER_ERASURE_REJECTED` events containing
  counts and reasons only — never a phone number, name, secret or code.

Procedure for staff (when the passenger cannot use the app): verify identity
in person or through the registered phone, record the request, use the same
endpoint on their behalf only with their explicit authorisation, and log the
interaction. Respond within 30 days. A request cannot be met by deleting
financial records; explain the retention basis instead.

Tests: `backend/src/tests/privacy.db.test.ts` proves isolation (one passenger
cannot see another's data, staff cannot use the passenger route), secret
exclusion, the erasure blocks, anonymisation, SMS cleanup, session revocation
and financial-record retention.

## 8. Audit integrity

Audit events are written in the same transaction as money movements, so a
payment cannot commit without its audit row. They record actor, action, entity
and non-secret metadata.

**Open:** immutability is enforced by application convention, not by the
database. Before go-live, the operator should:

- grant the API database role `INSERT`/`SELECT` only on `AuditEvent` (no
  `UPDATE`/`DELETE`), or attach a trigger that rejects both;
- ship audit rows to append-only storage or a WORM bucket for the retention
  period;
- define an alert for audit gaps or unexpected deletes.

## 9. Breach and incident response

1. **Detect** — job metrics, 5xx rates, login-lockout spikes, outbox backlog,
   payout reconciliation alerts, database and provider error logs. Application
   logs redact authorization headers, phone numbers, tokens and codes.
2. **Contain** — disable the affected SACCO M-Pesa account (`Disable` keeps
   history and stops new STK/payouts), revoke sessions, rotate the affected
   M-Pesa credentials or callback token, rotate `JWT_SECRET` with
   `JWT_PREVIOUS_SECRETS` for a controlled cutover.
3. **Assess** — identify the data categories and subjects affected using
   `AuditEvent`, `PaymentEvent` and `OutboxMessage` metadata. Do not copy raw
   personal data into tickets or chat.
4. **Notify** — where the DPA requires it, notify the ODPC without undue delay
   (and in any event within 72 hours of becoming aware) and inform affected
   data subjects if there is a high risk to them. The SACCO, as controller for
   its passengers, decides and issues subject notifications; Matatu OS supports
   it with facts and scope.
5. **Remediate** — fix the cause, add a regression test, and record the incident
   and decision in `.continuity/`.

## 10. Machine-checked controls

| Proof | Test | What it asserts |
| --- | --- | --- |
| Every route is protected | `backend/src/tests/routeAuth.test.ts` | Scans all router files: no unauthenticated route outside the allowlist; allowlisted routes (metrics, health, callbacks, login/refresh, invite acceptance) carry their required controls |
| Transport and origin controls | `backend/src/tests/securityHeaders.test.ts` | HSTS, CSP, `nosniff`, frame denial, referrer policy, request id, rejected unlisted origins, allowed web origin, structured 404 |
| Passenger data isolation and erasure | `backend/src/tests/privacy.db.test.ts` | Export only returns the caller's data and no secrets; erasure blocks, anonymises, revokes sessions, clears SMS, retains financial records; payment phone is an encrypted envelope in the raw table |
| Tenant payment isolation | `backend/src/tests/tenantPayments.db.test.ts` | A callback token confirms only its own SACCO's bookings |
| Money safety | `backend/src/tests/moneySafety.db.test.ts` | Caps, balance reservation, dual approval, one pending payment, ledger idempotency |
| Phone crypto | `backend/src/security/fieldCrypto.test.ts` | Envelope round-trip, tamper failure, blind-index stability |
| Startup posture | `backend/src/config/env.ts` tests / CI | Production rejects placeholder secrets, non-HTTPS origins, simulated payouts, and missing MFA roles |

Run `corepack pnpm test` from the repository root; database-backed tests skip
automatically when PostgreSQL is unavailable, and CI runs them against a
service container.

## 11. Open items before client go-live

These cannot be closed by code alone:

1. Register as a data controller/processor with the ODPC and display the
   registration details in the privacy notice.
2. Sign processor agreements with the hosting provider, Safaricom (Daraja) and
   Africa's Talking; confirm data residency and sub-processors.
3. Complete a DPIA for live tracking, payments and incident handling, and have
   the SACCOs approve it.
4. Publish the passenger privacy notice (plain-language summary of this
   document) in the app and at SACCO counters.
5. Approve the financial-record and GPS retention periods and implement the GPS
   maintenance rule.
6. Add database-level audit immutability and an append-only export.
7. Build and rehearse `FIELD_ENCRYPTION_KEY` rotation, including re-encryption
   of existing rows.
8. Have the deployment tested end to end over real TLS in staging — certificate,
   proxy headers, HSTS, callback reachability — before taking live money.
9. Commission an independent penetration test and remediate findings.
