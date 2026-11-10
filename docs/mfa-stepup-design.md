# MFA / step-up authentication — design only (Phase D, D8)

**Status:** Design contract for approval. **No code was written for this layer** — the
user chose "design only" for MFA. Everything in Phase D's other layers (D1–D7) is
implemented and tested; this document describes the *next* phase if/when you approve it.

## Goal

Add a second authentication factor for privileged principals (CREATOR, SACCO_ADMIN) and
require it as a **step-up** immediately before high-value actions — first and foremost M-Pesa
disbursements (`POST /saccos/:saccoId/finance/disburse`) and the M-Pesa credential probe —
so a stolen password or a hijacked JWT session alone cannot move money.

## Factor choice

Time-based One-Time Password (RFC 6238, TOTP, SHA-1, 30s period, 6 digits) — the same secret
format every authenticator app understands, no SMS cost, no third party. Design leaves room
for WebAuthn/passkeys as a second factor type later.

## Data model (Prisma)

```prisma
model MfaFactor {
  id         String   @id @default(cuid())
  userId     String
  type       MfaType  @default(TOTP)
  // TOTP shared secret is itself encrypted at rest with the same
  // field-Crypto as User.phone (see security/fieldCrypto.ts) — never stored plaintext.
  secretEnc  String
  verified   Boolean  @default(false)   // enrolled but not yet confirmed by a successful code
  confirmedAt DateTime?
  // Replay protection: record the counter/time window of the last accepted code.
  lastUsedStep BigInt?
  revokedAt  DateTime?
  createdAt  DateTime @default(now())
  user       User     @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, revokedAt])
}

enum MfaType { TOTP }

model StepUpGrant {
  id        String   @id @default(cuid())
  userId    String
  scope     String            // e.g. "finance.disburse", "payments.integration.probe"
  expiresAt DateTime          // short-lived: 5 minutes default
  consumedAt DateTime?        // single-use
  createdAt DateTime @default(now())
  @@index([userId, scope, expiresAt])
}
```

`User` gains `mfaFactors MfaFactor[]` and `stepUpGrants StepUpGrant[]`.

## Backend contract (endpoints — none exist yet)

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| `POST` | `/api/v1/auth/mfa/enroll` | `authenticate` | Generate a TOTP secret + `otpauth://` provisioning URI (QR). Returns secret **once**, factor left `verified:false`. |
| `POST` | `/api/v1/auth/mfa/verify-enrollment` | `authenticate` | Submit a 6-digit code to confirm the factor flips `verified:true`. Rejects on bad code. |
| `POST` | `/api/v1/auth/mfa/challenge` | `authenticate` | For a protected `scope`, submit a code; on success mint a single-use `StepUpGrant(scope, 5m)`. Rate-limited (see below). |
| `POST` | `/api/v1/auth/mfa/disable` | `authenticate` + **current MFA code** | Revoke all factors. Requires the factor it is removing (anti-takeover). |
| `GET`  | `/api/v1/auth/mfa/status` | `authenticate` | `{ enrolled, verified, types }` for UI gating. |

Recovery: an admin-initiated, audited reset flow (out of scope) rather than self-service
codes, to keep the trust boundary tight.

## Enforcement (middleware)

```
requireStepUp(scope: string): RequestHandler
  - if the actor's role is not in MFA_REQUIRED_ROLES  -> pass (unchanged today)
  - if no verified MfaFactor exists for the user      -> 428 PRECONDITION_REQUIRED { code: "MFA_ENROLLMENT_REQUIRED" }
  - else look for an unconsumed StepUpGrant(scope) that is unexpired
       present & valid -> mark consumed, next()
       missing         -> 428 { code: "MFA_STEP_UP_REQUIRED", scope }
```

The disburse and probe routes would compose `requireStepUp("finance.disburse")` **after**
the existing `requireSaccoFeature("finance_ledger_payouts")` + `requireRoles(...)`. Because the
grant is single-use, each money movement re-challenges — there is no long-lived "MFA OK" flag.

## TOTP verification rules (fail closed)

- Accept only the current 30s window ±1 for clock skew; reject any window `<= lastUsedStep`
  (strict replay prevention) using constant-time comparison of the HMAC digest.
- The provisioning secret is stored encrypted at rest (reuse D7 `encryptField`), never in logs
  (already covered by D1 redaction — add `req.body.code`, `secret` to the redaction list).
- Per-factor attempt counter: 5 bad codes within 10 min locks that factor for 15 min (reuse the
  `LoginAttemptTracker` pattern, keyed `mfa:<factorId>`), audited as `MFA_CHALLENGE_FAILED`.

## Rate limiting & audit

- New limiter `mfaLimiter` on `/auth/mfa/challenge` (e.g. 5/min/IP) alongside existing limiters.
- Audit events: `MFA_ENROLLED`, `MFA_VERIFIED`, `MFA_CHALLENGE_OK`, `MFA_CHALLENGE_FAILED`,
  `MFA_STEP_UP_CONSUMED`, `MFA_DISABLED`. Reuse `recordAudit`.
- Feed challenge failures into the D6 `AnomalyDetector` as a `MFA_FAILURE_SPIKE` rule.

## Rollout / migration safety (must not break the 101 passing tests)

1. Land schema + `MfaFactor`/`StepUpGrant` + crypto storage; **enforce nothing yet** (all roles
   pass `requireStepUp` because `MFA_REQUIRED_ROLES` defaults to empty).
2. Add the four endpoints + enrollment UI behind a Creator/Admin toggle; enroll real users.
3. Flip `MFA_REQUIRED_ROLES=[CREATOR, SACCO_ADMIN]` and wire `requireStepUp` on disburse/probe.
4. Each stage is independently typecheck'd, unit-tested (TOTP vectors, replay, grant TTL) and
   integration-tested; `requireStepUp` defaults to allow so an incomplete deploy stays green.

## Explicit non-goals of this phase

No SMS/OTP delivery integration, no WebAuthn, no shared "trusted device" cookie, no self-service
recovery codes — all deferred so the first increment is small and reversible.

## Rough effort estimate (if approved)

Backend + tests ≈ 1 phase; four-app UI (enrollment, QR, challenge prompt on payout) ≈ a second
phase. Recommended to implement backend + Creator/Admin step-up first, mobile prompts after.
