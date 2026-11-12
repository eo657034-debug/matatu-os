# Premium subscriptions and fare setting

Premium is the paid plan a SACCO buys from the platform. It is billed monthly in
Kenyan shillings by M-Pesa STK push to the SACCO admin's phone. The Creator can
also grant a term manually when money arrives outside Daraja.

Premium unlocks the entitlement set in `ENTITLEMENTS.PREMIUM`:

- `fleet_map_tracking`
- `analytics_exports`
- `finance_ledger_payouts`
- `incidents_crm`

BASIC has none of them. The Creator role bypasses entitlement checks.

## Pricing

The monthly price is set by the SACCO's **peak active-vehicle count** during the
trailing 30 days:

| Active vehicles | Price per 30 days |
| --- | --- |
| 0–24 | KES 10,000 (the minimum) |
| 25–49 | KES 15,000 |
| 50+ | KES 30,000 |

Pricing lives in `backend/src/modules/billing/pricing.ts`. Amounts are stored in
minor units (`1_000_000` = KES 10,000). An empty fleet still pays the minimum, so
Premium is never free by accident.

### How the peak is measured

- `FleetSnapshot` stores one high-water row per SACCO per UTC day. A row is only
  ever raised, so retiring vehicles later in the day does not erase what the
  SACCO actually ran with.
- `captureFleetPeak` runs when a vehicle is created and from the daily
  `FLEET_SNAPSHOT_INTERVAL_MS` job for every active SACCO.
- `peakActiveVehicles` takes the max of the 30-day snapshot window and the live
  active-vehicle count, so a SACCO that grew since the last snapshot is billed
  correctly.
- The charged peak is copied onto the `Subscription` row (`vehiclePeak`) at
  checkout or grant time, so a later fleet change cannot rewrite an old invoice.

## Billing flow (M-Pesa)

Admin console → plan card → phone number → **Send payment request**.

1. `POST /api/v1/saccos/:saccoId/subscription/checkout` requires a fresh MFA
   step-up for `billing.subscribe` and a client idempotency key.
2. The route locks the SACCO row, reuses a pending order younger than 5 minutes,
   and cancels stale pending orders before creating a new one. Two taps cannot
   open two STK prompts.
3. Daraja receives the amount in whole shillings and an `AccountReference` of at
   most 12 characters derived from the SACCO registration.
4. The order stays `PENDING` until Daraja calls
   `/api/v1/subscriptions/mpesa/callback`. The callback URL carries the
   subscription token as a query parameter because Daraja cannot send custom
   headers.
5. On a verified success the order becomes `ACTIVE` and the SACCO plan becomes
   `PREMIUM`. The new term starts at `max(now, current active expiry)`, so a
   renewal extends the paid period instead of overlapping it.
6. A failure result cancels the order with the provider's reason. A success with
   a mismatched amount is stored as `RECONCILIATION_REQUIRED` and never
   activates Premium; the receipt is left for manual reconciliation.
7. A late success after the pending order was cancelled still activates the paid
   term (the customer's money arrived) and is audited with `latePayment: true`.
   A replayed callback never extends the term twice.

Subscription money is platform revenue, so these payments always use the
platform `MPESA_*` account. They never consult a tenant's
`SaccoMpesaAccount`.

## Manual platform grant

Creator console → **Premium billing** → grant form.

- `POST /api/v1/saccos/:saccoId/subscription/grant` is Creator-only and requires
  step-up for `platform.provision`.
- A note of at least 3 characters is mandatory; it is stored on the row and in
  the audit event.
- The term extends from the current active expiry, exactly like a renewal.
- The grant writes an `ACTIVE`/`MANUAL` order, sets the SACCO plan to `PREMIUM`,
  and records `SUBSCRIPTION_GRANTED`.

## Expiry and grandfathering

`expireLapsedSubscriptions` runs every 15 minutes with the background jobs:

- claims `ACTIVE` orders whose `expiresAt` has passed and marks them `EXPIRED`
- drops the SACCO to `BASIC` only when no other `ACTIVE` order still covers it
- never touches a SACCO that has `plan = PREMIUM` but no subscription row. That
  state is a deliberate platform provision and is reported as `grandfathered` in
  the summary.

`cancelStaleSubscriptionOrders` closes abandoned `PENDING` checkout attempts
after 15 minutes so the next attempt is not blocked. It first asks Daraja what
became of the attempt:

- a terminal failure (for example `1032` cancelled or `1037` timeout) cancels the
  order with the provider's reason;
- a success, a still-processing prompt, an unreadable answer, or a platform
  account that cannot be queried cancels the order but records
  `SUBSCRIPTION_RECONCILIATION_REQUIRED` with the checkout ID and Daraja outcome,
  because the payer may have been charged without a callback arriving. Operators
  reconcile that against the M-Pesa statement before granting or retrying.

The checkout route no longer cancels stale pending orders itself; it leaves them
to this sweep so a completed payment is never discarded.

## API summary

| Method | Path | Access |
| --- | --- | --- |
| GET | `/api/v1/saccos/:saccoId/subscription` | Creator, SACCO admin |
| POST | `/api/v1/saccos/:saccoId/subscription/checkout` | Creator, SACCO admin + step-up `billing.subscribe` |
| POST | `/api/v1/saccos/:saccoId/subscription/grant` | Creator + step-up `platform.provision` |
| POST | `/api/v1/subscriptions/mpesa/callback` | Daraja, callback token |

The same routes are mounted under the role namespaces
(`/api/admin/...`, `/api/creator/...`, and so on).

The summary returns the current status, `activeUntil`, the pending order (if
younger than 15 minutes), live and peak vehicle counts, the current price, the
tier table, `mpesaReady`, and the last 10 orders. Phone numbers are masked there
(`2547***78`); the encrypted number never leaves the database except to Daraja.

## Fare setting

The passenger fare is set by the SACCO admin (Admin console → routes → fares)
and by the driver on the crew app's **Sell** panel:

- Backend: `POST /api/v1/saccos/:saccoId/routes/:routeId/fares` allows
  `CREATOR`, `SACCO_ADMIN`, `DISPATCHER`, `DRIVER`, and `RELIEF_DRIVER`.
  Conductors, turnboys, and inspectors can sell at the set fare but cannot change
  it.
- The crew editor writes a rule that applies every day from the moment it is
  saved. The newest rule wins at quote time, and the sell panel refreshes to the
  new fare immediately.
- Every fare change is audited as `FARE_RULE_CREATED` with the actor, stages, and
  amount.

## Configuration

| Variable | Purpose |
| --- | --- |
| `MPESA_*` platform set | Collects subscription money; requires consumer key/secret, short code, passkey, and a complete callback URL |
| `SUBSCRIPTION_CALLBACK_URL` | Optional override for the callback Daraja calls; defaults to `<PUBLIC_API_BASE_URL>/api/v1/subscriptions/mpesa/callback`. Must be HTTPS in production |
| `SUBSCRIPTION_CALLBACK_TOKEN` | Token expected by the subscription callback; falls back to `MPESA_CALLBACK_TOKEN`. At least 16 characters |
| `MFA_REQUIRED_ROLES` | Include `SACCO_ADMIN` so paying for Premium requires step-up; `CREATOR` already covers grants |

In production, config validation fails closed when platform M-Pesa credentials
are present without a subscription callback token (or the shared callback token
it falls back to).

## Tests

- `backend/src/tests/subscriptionPricing.test.ts` — tier boundaries, minimum
  price, 30-day term.
- `backend/src/tests/subscriptions.db.test.ts` — snapshot high-water mark,
  checkout reuse/idempotency, callback auth/amount/replay/late success, grant
  extension, expiry downgrade vs. grandfathering, stale-order reconciliation,
  driver fare permissions.
- `backend/src/tests/provider.test.ts` — Daraja STK status classification
  (success, terminal failure, still processing, unrecognised, unreachable).
  Daraja HTTP is stubbed; the suite still writes and removes rows in the
  configured database.
