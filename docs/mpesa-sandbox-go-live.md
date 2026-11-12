# M-Pesa sandbox go-live

This document covers connecting a SACCO's own Daraja application, taking it
through a verified sandbox round trip, and switching to production. It never
contains secret values.

Production and staging use **per-SACCO accounts**: each tenant connects its own
Daraja app in the Admin console under **M-Pesa setup**, and the API accepts
callbacks only for the SACCO named in the callback URL. The platform-wide
`MPESA_*` values below are a development convenience for local work and demos;
they are never used in production.

`PUBLIC_API_BASE_URL` is the public origin Daraja can reach. Every callback URL
is issued from it (`…/api/v1/payments/mpesa/…?saccoId=…&token=…`), so it must be
HTTPS wherever real phones will pay.

## Per-SACCO onboarding

1. Sign in to the Admin console as a SACCO administrator (`finance_ledger_payouts`
   entitlement required) and open **M-Pesa setup**.
2. Enter the Daraja environment, short code and type (PayBill or Till), consumer
   key, consumer secret and passkey. Add the B2C initiator name and security
   credential only when this SACCO will pay out. The security credential is the
   initiator password encrypted with Safaricom's public certificate.
3. Save with a fresh authenticator code (`payments.credentials.manage`
   step-up). The response shows the five callback URLs and, on first save only,
   the SACCO's callback token. Copy them into the Daraja portal, or press
   **Register C2B URLs** to call `registerurl` for you.
4. Press **Verify credentials** for a no-money OAuth probe; the result and
   timestamp are recorded on the account.
5. Rotate the callback token if a URL may have leaked, then re-register the C2B
   URLs — the previous token is rejected immediately. **Disable** stops new
   payment requests and payouts while letting in-flight settlements finish.

The same operations are available over the API (all writes require the step-up
scope and are audited; no endpoint ever returns a credential):

| Action | Request |
| --- | --- |
| Read masked setup | `GET /api/v1/saccos/:saccoId/payments/mpesa` |
| Create or update | `PUT /api/v1/saccos/:saccoId/payments/mpesa` |
| OAuth probe | `POST /api/v1/saccos/:saccoId/payments/mpesa/probe` |
| Register C2B | `POST /api/v1/saccos/:saccoId/payments/mpesa/register-c2b` |
| Rotate callback token | `POST /api/v1/saccos/:saccoId/payments/mpesa/rotate-token` |
| Disable | `POST /api/v1/saccos/:saccoId/payments/mpesa/disable` |
| Settlement statement | `GET /api/v1/saccos/:saccoId/payments/mpesa/reconciliation?days=7` |

A short code can be linked to only one SACCO; a second claim returns `409
MPESA_SHORTCODE_TAKEN`.

## Platform fallback (local development only)

The table below describes the optional platform-wide values in `.env`. They let
a local or demo SACCO collect without its own account. Production ignores them
and every SACCO must connect its own Daraja app. If a deployment does set any of
`MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORT_CODE`,
`MPESA_PASSKEY` or `MPESA_CALLBACK_URL`, production validation requires the
complete set plus `MPESA_CALLBACK_TOKEN`.

### Current local state

| Setting | State | Notes |
| --- | --- | --- |
| `MPESA_ENVIRONMENT` | `sandbox` | |
| `MPESA_CONSUMER_KEY` | set | Looks like a Daraja sandbox consumer key. |
| `MPESA_CONSUMER_SECRET` | **missing** | The value supplied earlier was identical to the sandbox passkey, and Daraja rejected the pair with HTTP 400. The real Consumer Secret is still needed. |
| `MPESA_SHORT_CODE` | `174379` | Standard sandbox test short code. |
| `MPESA_PASSKEY` | set | Standard sandbox passkey for short code `174379`. Replace it together with a production short code. |
| `MPESA_CALLBACK_URL` | `http://127.0.0.1:8080/...` | Safaricom cannot reach this, and Daraja requires HTTPS. |
| `MPESA_CALLBACK_TOKEN` | empty | Development only. Required in production only if platform M-Pesa values are set. |
| Credential probe | `configured:false, ok:false` | Correct fail-closed state while the secret is missing. |

`GET /api/v1/payments/integration` (Creator) reports which slots are populated
and whether callback URLs are HTTPS, never the values. `POST
/api/v1/payments/integration/probe` performs a no-money OAuth check.

## Fail-closed behavior

- STK needs an active SACCO account with consumer key, secret, short code and
  passkey. Without one, `POST …/payments/stk` returns `503
  MPESA_NOT_CONFIGURED` before a payment row is created. A disabled account
  refuses new payment requests the same way.
- Live payouts (`PAYOUT_MODE=live`) need the SACCO's account to include a B2C
  initiator name and security credential; a payout is refused with `503
  PAYOUTS_NOT_CONFIGURED` otherwise. The env schema requires the three payout
  limits and an HTTPS `PUBLIC_API_BASE_URL`.
- `NODE_ENV=production` refuses to start with placeholder secrets, localhost or
  HTTP `WEB_ORIGIN`, non-production Daraja mode, or a missing/non-HTTPS
  `PUBLIC_API_BASE_URL`. If platform M-Pesa values are present they must form a
  complete set and include `MPESA_CALLBACK_TOKEN`.

## 1. Connect the SACCO's Daraja app

1. Sign in to the [Daraja portal](https://developer.safaricom.co.ke/) with the
   account that owns the app.
2. Open the app and copy the **Consumer Key**, **Consumer Secret** (not the
   passkey) and, for payouts, the initiator name and security credential.
3. Open **M-Pesa setup** in the Admin console, or `PUT
   /api/v1/saccos/:saccoId/payments/mpesa`. Enter the environment, short code
   and type, consumer key, secret and passkey. Values are encrypted at rest,
   never commit them, and never paste them into chat or ticket systems.
4. For sandbox STK, the consumer key, secret, short code `174379` and the
   standard passkey belong to the same sandbox app. Mixing values from different
   apps produces `invalid_client` / HTTP 400.

## 2. Make the callbacks reachable over HTTPS

Set `PUBLIC_API_BASE_URL` to the public origin, then copy the callback URLs the
setup screen shows into the Daraja portal (or press **Register C2B URLs**).
Daraja posts to a public HTTPS URL. Pick one:

- **Staging (preferred):** deploy using
  [`docs/staging-https-runbook.md`](staging-https-runbook.md), then set
  `PUBLIC_API_BASE_URL=https://api.staging.example.com`.
- **Tunnel for a short test:** expose only the API through a trusted HTTPS
  tunnel (for example `cloudflared` or `ngrok`) and use its `https://…` origin.
  Keep the tunnel closed outside the test window.

Daraja cannot send custom headers, so each SACCO's token **must** be in its
registered URL's query string. The API also accepts `Authorization: Bearer
<token>` and `x-callback-token` for manual requests. Treat the URLs as secrets:
reverse-proxy access logs include query strings, so restrict log access and
rotate the SACCO's token (then re-register) if one leaks. The token in a URL is
valid only for that SACCO; another tenant's callback is rejected.

## 3. Verify

Per SACCO, **Verify credentials** performs a no-money OAuth check and records
the result:

```powershell
# When MFA_REQUIRED_ROLES includes SACCO_ADMIN, first mint a single-use grant:
# POST /api/v1/auth/mfa/challenge  { "code": "<authenticator code>", "scope": "payments.credentials.manage" }
# The grant lasts five minutes and is consumed by this one request.
Invoke-RestMethod -Method Post -Uri https://<host>/api/v1/saccos/<saccoId>/payments/mpesa/probe `
  -Headers @{ Authorization = "Bearer <access token>" }
```

A healthy sandbox response is:

```json
{ "data": { "configured": true, "ok": true, "environment": "sandbox", "message": "Daraja sandbox credentials are valid (OAuth token issued)." } }
```

The platform fallback used by local development can still be probed with
`POST /api/v1/payments/integration/probe` (Creator), and without the HTTP layer:

```sh
cd backend
corepack pnpm exec tsx --eval '(async () => { const { probeMpesaCredentials } = await import("./src/modules/payments/provider.ts"); console.log(await probeMpesaCredentials()); })();'
```

## 4. Sandbox round trip

1. Sign in to the passenger app as a passenger with an active membership, on a
   SACCO whose sandbox account is active and verified.
2. Create a booking hold on a scheduled trip (the fare is locked into the
   booking).
3. Start payment with the test MSISDN `254708374149` and an idempotency key of
   at least 16 characters:
   `POST /api/v1/saccos/:saccoId/trips/:tripId/bookings/:bookingId/payments/stk`
   with `{ "phone": "254708374149", "idempotencyKey": "<16+ chars>" }`.
4. Expect `202` with `checkoutRequestId`. Sandbox payments may not ring a real
   handset; use the Daraja sandbox simulator to deliver the STK callback.
5. A payment is confirmed only when the callback has `ResultCode: 0`, a non-empty
   receipt, and an amount exactly equal to the locked fare rounded up to whole
   shillings. A mismatched amount produces `RECONCILIATION_REQUIRED`; the booking
   stays unconfirmed.
6. Replaying the same callback is idempotent (`providerEventId` is derived from
   checkout id, result code and receipt). A genuine settlement produces the
   booking confirmation, boarding pass and three ledger entries.

Useful checks:

```sh
# Last payment events for the test booking (psql)
select "eventType", "createdAt" from "PaymentEvent" order by "createdAt" desc limit 5;
# A confirmed booking has status CONFIRMED and a boarding pass
select status, "holdExpiresAt" from "Booking" where reference = '<booking reference>';
```

Do not test with real money or production short codes in sandbox.

## 5. B2C payouts (production only)

- `PAYOUT_MODE=live` pays out through each SACCO's own account, which must
  include the initiator name and security credential (the initiator password
  encrypted with Safaricom's public certificate). A payout is refused with
  `PAYOUTS_NOT_CONFIGURED` when the tenant account cannot pay out.
- Keep staging at `PAYOUT_MODE=disabled`; `simulated` never moves money and is
  rejected in production.
- Payouts settle only from the provider callback or an explicit operator
  reconciliation. An unknown submission outcome is held as
  `RECONCILIATION_REQUIRED` and never retried automatically.
- With `MFA_REQUIRED_ROLES=CREATOR,SACCO_ADMIN`, disbursements, approvals, and
  reconciliations require a fresh authenticator code (or a recovery code).
- Live payouts must set `PAYOUT_MAX_PER_TRANSACTION_MINOR`,
  `PAYOUT_DAILY_LIMIT_MINOR`, and `PAYOUT_APPROVAL_THRESHOLD_MINOR`
  explicitly; the API will not start in live mode without them.
- Owner payouts are capped by the unremitted split balance. A payment split
  credits the owner share, and settled payout entries plus pending payouts are
  subtracted before a new payout is accepted.
- Payouts at or above the approval threshold stay `PENDING` and are not sent to
  M-Pesa until a different SACCO admin approves them. The approver cannot be
  the requester.

## 6. Production switch checklist

- [ ] Each SACCO has a production Daraja app: consumer key/secret, production
      short code and its passkey (sandbox values are rejected). A short code is
      linked to one SACCO only.
- [ ] `NODE_ENV=production`, `MPESA_ENVIRONMENT=production`, and an HTTPS
      `PUBLIC_API_BASE_URL`.
- [ ] Every SACCO saved its account in **M-Pesa setup**, copied the issued
      callback URLs (or registered C2B), and shows a successful verification.
- [ ] The callback token shown at first save is stored in the SACCO's own
      secret record; rotating it requires re-registering the C2B URLs.
- [ ] A long random `JWT_SECRET` and `FIELD_ENCRYPTION_KEY` are in the secret
      manager (platform `MPESA_*` values may stay empty).
- [ ] `MFA_REQUIRED_ROLES=CREATOR,SACCO_ADMIN` and every operator enrolled with a
      verified authenticator plus recovery codes.
- [ ] Explicit `PAYOUT_MAX_PER_TRANSACTION_MINOR`,
      `PAYOUT_DAILY_LIMIT_MINOR`, and `PAYOUT_APPROVAL_THRESHOLD_MINOR` chosen
      with the SACCO (defaults are KES 50,000 / KES 200,000 / KES 25,000).
- [ ] Each SACCO's `POST …/payments/mpesa/probe` returns `ok:true`.
- [ ] One controlled low-value STK payment confirms end to end.
- [ ] The daily settlement statement shows the test payment with no open
      exceptions.
- [ ] `PAYOUT_MODE` stays `disabled` until B2C callbacks are proven.
- [ ] One low-value live payout is approved by a second admin, settles from the
      result callback, and posts exactly one ledger entry.
- [ ] Staging runbook smoke checks and backups pass
      ([`docs/staging-https-runbook.md`](staging-https-runbook.md)).

### Producing the B2C security credential

The security credential is the initiator password encrypted with Safaricom's
public certificate. Generate it on the operator's machine; only the encrypted
output is pasted into **M-Pesa setup**.

1. Download the public certificate for the environment from the Daraja portal
   (sandbox or production). Keep the initiator password in the SACCO's secret
   store — it is never typed into the dashboard.
2. If the certificate is DER, convert it:

   ```sh
   openssl x509 -inform der -in ProductionCertificate.cer -out production.pem
   ```

3. Encrypt the password (use the sandbox certificate for sandbox):

   ```sh
   printf '%s' "$INITIATOR_PASSWORD" > initiator.txt
   openssl smime -encrypt -aes256 -in initiator.txt -binary -outform DEM \
     -out securityCredential.b64 production.pem
   rm initiator.txt
   ```

4. Join the output into a single line (no PEM headers, no line breaks) and paste
   it into **B2C security credential** with the initiator name. The API stores
   the value encrypted and never returns it.

Confirm the pair with a KES 1 payout to the initiator's own number before the
SACCO uses it in production. A wrong certificate or password fails closed: the
payout is refused or held as `RECONCILIATION_REQUIRED`, never silently paid.
