# Client assurance and pilot playbook

Internal working document — 11 November 2026. This is an operating playbook, not a
certificate. Nothing here replaces an independent penetration test, Safaricom
Go-Live approval, or legal review.

## 1. What we are actually selling

Matatu OS is not a wallet and not a payment aggregator. It is the operations and
control layer on top of each SACCO's **own** M-Pesa short code.

Three promises, in the order a SACCO owner cares about them:

1. **The money lands in your paybill, not ours.** Each SACCO registers its own
   Daraja app. STK and C2B collections settle to that SACCO's short code. In
   production the platform refuses to start with platform-wide fallback
   credentials, so a SACCO cannot accidentally collect into someone else's till.
2. **Money cannot leave without evidence and two people.** Every payout is
   capped per transaction and per Nairobi day, limited to the unremitted owner
   balance, requires an MFA step-up, and above the approval threshold requires a
   different SACCO administrator to approve it. Self-approval is rejected.
3. **Every shilling has a line and a report.** A confirmed payment posts a
   three-way split (owner, SACCO, platform). Refunds post proportional
   reversals. The reconciliation statement groups collections, payouts, and
   open exceptions by East Africa Time day.

The platform fee is recorded as a ledger accrual, not moved automatically. The
SACCO keeps control of its account; the platform invoices from the statement.
That distinction is the trust story and should stay true commercially.

## 2. What is proven in the code today

These are repeatable checks, not opinions.

- **Route authorization is machine-checked.** `backend/src/tests/routeAuth.test.ts`
  enumerates all 96 route declarations. Any route without `authenticate` fails
  the suite unless it is on a 12-entry allowlist, and each allowlisted route is
  asserted to still carry its compensating control (rate limiter, per-SACCO
  callback token, metrics bearer token). Adding an unauthenticated endpoint
  breaks the build.
- **Live boundary probes** on the running API (11 Nov 2026):
  | Probe | Result |
  | --- | --- |
  | Anonymous → `/saccos`, finance ledger, `/me/data-export` | 401 |
  | Passenger → finance ledger | 403 |
  | Driver → staff roster | 403 |
  | Admin of SACCO A → ledger/staff/M-Pesa/ratings of SACCO B | 403 on all four |
  | Creator → any SACCO ledger | 200 (platform role, intended) |
  | Daraja callback with missing or wrong token | 401 |
  | Metrics without token | 404 (endpoint does not exist until a token is configured) |
- **Full backend suite: 174 passed, 0 failed, 0 skipped.** It includes
  database-backed proof of: per-tenant callback isolation, another SACCO's
  booking unconfirmable through this SACCO, one pending STK per booking,
  exactly-once ledger splits on replay, late success quarantined instead of
  credited, payout caps and daily limits, unremitted-balance reservation,
  second-administrator approval, MFA replay rejection, recovery-code rotation,
  and the disbursement route requiring enrollment plus step-up when the role is
  enforced.
- **Field encryption at rest.** Phone numbers and MFA/TOTP secrets are
  AES-256-GCM envelopes; equality lookups use an HMAC blind index. A database
  dump does not reveal phone numbers.
- **Callback tokens never reach logs.** The request serializer strips query
  strings, so a Daraja token in a callback URL cannot be harvested from
  application logs. Proven with a live probe.
- **Production rehearsal passed** on the current build: config validation,
  health, metrics auth, CORS allowlist, HSTS, and callback-token log redaction.

## 3. What is not approved — do not claim it

Say these plainly to a client; they build more trust than silence.

- No independent penetration test has been performed. No SOC 2, ISO 27001, or
  similar certification exists. Do not imply one.
- Safaricom Daraja **Go-Live** approval is per short code and has not been
  granted for any SACCO. Sandbox proofs and a runbook exist; production
  credentials and a real-handset callback do not.
- B2C payouts need the SACCO's initiator name and encrypted security
  credential. Until supplied, payouts stay disabled.
- SMS delivery needs Africa's Talking credentials. Without them, invite and
  trip-assignment messages remain queued in the outbox.
- MFA is not enrolled on the privileged accounts yet. In production the API
  refuses to start unless `MFA_REQUIRED_ROLES` includes `CREATOR` and
  `SACCO_ADMIN`.
- Data-protection registration and paperwork (ODPC registration, DPIA,
  processor agreements, retention sign-off) are drafted in
  `docs/data-protection.md` but not filed.
- A dependency audit currently reports 1 critical and 27 high advisories, all
  in build-time tooling (Expo CLI, Prisma CLI, postcss). They do not run in the
  API request path, but a multi-million project must clear them before handover.
- No load test at realistic SACCO volume (concurrent boardings, callback bursts)
  has been run.
- There is no uptime SLA, on-call rota, or monitored backup yet. A restore drill
  was completed, but the schedule must be operational.

## 4. Money-flow model

```
Passenger
   |  STK push or C2B paybill payment
   v
SACCO's own M-Pesa short code  ------------------------------+
   |  authenticated callback (per-SACCO token)                |
   v                                                          |
Payment (PENDING -> VERIFIED)                                 |
   |                                                          |
   +--> Ledger: VEHICLE_OWNER_PAYOUT  (accrual)               |
   +--> Ledger: SACCO_REVENUE         (accrual)               |
   +--> Ledger: PLATFORM_FEE          (accrual, invoiced)     |
                                                              |
Payout request (caps + balance + MFA + second admin)          |
   |                                                          |
   v                                                          |
SACCO's own B2C  ---------------------------------------------+
   |  signed result or timeout callback
   v
Payout settled, or held as RECONCILIATION_REQUIRED
```

The platform never holds passenger money. It can only *instruct* a payout from
the SACCO's account, inside caps, with two administrators and an MFA grant.

## 5. Failure scenarios and the designed response

| Scenario | What the system does |
| --- | --- |
| Callback never arrives | After 15 minutes the attempt is closed `FAILED` and flagged; a later success is quarantined, not credited |
| Duplicate callback | Provider event id and ledger uniqueness make replay a no-op |
| Amount mismatch | Payment is not confirmed; event is marked for reconciliation |
| Callback claims another tenant | Rejected before any state change |
| Short code already used by another SACCO | Credential save is refused |
| B2C accepted but no response | Held `RECONCILIATION_REQUIRED`; never retried automatically |
| Payout exceeds owner balance | Refused inside a row-locked transaction |
| Two admins act at once | Conditional claims let exactly one win; the loser gets a conflict |
| Refund after settlement | Proportional negative ledger reversal; payment marked refunded |
| Staff member leaves | Session revoked, roster access removed, audit trail retained |

## 6. Pilot design (recommended first client)

Scope: one SACCO, one route, two vehicles, four weeks, one dispatcher, one
conductor, two administrators.

Commercial guardrails:

- Live payouts enabled only after a successful test STK and a test payout of a
  token amount.
- Conservative per-transaction and daily caps for the first two weeks; raise
  only after two clean weekly tie-outs.
- Platform fee invoiced monthly from the reconciliation statement, not deducted
  automatically.
- Written refund policy signed before the first passenger payment.

Operating rhythm:

- **Daily (SACCO finance):** open the M-Pesa setup reconciliation statement;
  every open exception must be explained or escalated the same day.
- **Weekly (platform + SACCO):** tie the ledger's verified collections and
  settled payouts to the Safaricom M-Pesa statement; sign the tie-out.
- **Monthly:** invoice platform fee from the accrual; review payout caps,
  staff roster, and MFA status.

Exit criteria before expanding to more routes or SACCOs:

- Zero unresolved exceptions older than 24 hours for two consecutive weeks.
- 100% weekly ledger-to-statement tie-out.
- Zero payouts outside caps, zero self-approvals, zero unapproved disbursements.
- Both administrators enrolled in MFA and recovery codes stored offline.
- Backup restore rehearsed on the production host.

## 7. Twenty-minute demo script

1. **Passenger books and pays** (5 min). Show seat hold, fare lock, STK prompt.
   Point out that the payment only verifies from the server callback.
2. **Admin sees the money arrive** (3 min). Open M-Pesa payments and the split
   ledger: owner, SACCO, platform lines from one payment. Say: "this is the
   same payment, split three ways, posted once."
3. **Payout controls** (5 min). Request a payout; show the cap, the balance
   check, the MFA prompt, and the second-administrator approval. Attempt
   self-approval and let it fail.
4. **Reconciliation** (4 min). Show the daily statement and the exception
   queue. Explain the 15-minute stale sweep and the no-auto-retry rule.
5. **Isolation and privacy** (3 min). Show that a second SACCO is invisible;
   show the masked phone numbers; explain encryption at rest.

Do not demo: live production payouts before Go-Live approval, fallback
credentials, or any screen showing a real customer phone number.

## 8. Per-SACCO onboarding checklist

- [ ] Daraja app created; consumer key/secret, passkey, short code, code type.
- [ ] B2C initiator name and security credential (if payouts are in scope).
- [ ] Callback URLs registered with the SACCO's per-tenant token.
- [ ] Test STK of a token amount confirmed end to end on a real handset.
- [ ] Test payout settled through the provider callback.
- [ ] Two administrators invited, passwords set, MFA enrolled, recovery codes
      stored offline.
- [ ] Dispatcher, conductor, and drivers invited; vehicle assignments made.
- [ ] Routes, stages, and fares loaded and spot-checked.
- [ ] Opening ledger baseline agreed (there is no migration of historical cash).
- [ ] Support contacts, escalation path, and refund policy signed.
- [ ] Caps and approval threshold written into the pilot agreement.

## 9. Objection handling

- **"What if your servers go down?"** Daraja retries callbacks and the
  reconciliation queue catches anything missed. Payouts are never retried
  automatically, because a blind retry is how money leaves twice.
- **"What if one of my staff steals?"** No shared logins, MFA on privileged
  roles, dual approval above the threshold, hard caps, and an audit event for
  every transition. The platform cannot stop collusion between two
  administrators; the caps and the monthly statement limit the damage.
- **"Can you see my customers' numbers?"** The application shows masked
  numbers; the database stores encrypted envelopes. Platform operators with
  both database and key access are the remaining trust boundary, which is why
  keys live in the secret manager and access is audited.
- **"Who holds our money?"** The SACCO does. The platform instructs, records,
  and reconciles; it does not pool funds.
- **"What if we leave?"** CSV exports exist for operations and finance; the
  ledger and audit trail remain the SACCO's records. Agree the exit format in
  the contract.

## 10. Before real money moves (owner: platform + SACCO)

1. Domain and TLS host provisioned; production env validated.
2. Per-SACCO Daraja Go-Live credentials installed via `deploy/mpesa-tenant.env`.
3. B2C initiator and security credential installed.
4. Africa's Talking sender ID and keys installed; one live SMS proven.
5. MFA enrolled for every privileged account.
6. Independent penetration test complete; findings closed or accepted in writing.
7. ODPC registration, DPIA sign-off, and processor agreements filed.
8. Backups scheduled, monitored, and restored once on the production host.
9. Alerting wired to the metrics endpoint (jobs, stale payouts, callback
   failures).
10. Load test at pilot volume; document the result.
