# In-app assistant

Every one of the four browser apps (Creator, SACCO Admin, Crew, Matatu GO) carries a
floating **Assistant** panel. It answers questions from live data and can perform the
same actions the operator could perform by hand, under the same guards.

The assistant is **off unless configured**. With `AI_PROVIDER=none` (the default) the
`/api/v1/assistant/status` endpoint returns `enabled: false`, chat endpoints answer
`503 ASSISTANT_NOT_CONFIGURED`, and the panel never renders.

## Configuration

Set these on the API host (`deploy/env.production.example` carries the block):

| Variable | Meaning |
| --- | --- |
| `AI_PROVIDER` | `none` (off), `openai`, or `anthropic`. |
| `AI_API_KEY` | Provider key (minimum length enforced; never commit it). |
| `AI_MODEL` | e.g. `gpt-4o-mini` or `claude-sonnet-4-5`. |
| `AI_BASE_URL` | Optional compatible endpoint (gateways, self-hosted proxies). |
| `AI_DAILY_MESSAGES` | Questions per user per rolling 24 h (default 200). |
| `AI_ACTION_TTL_MINUTES` | How long a confirmation card stays valid (default 15). |

Startup fails if `AI_PROVIDER` is set without a key and model. To switch the assistant
off immediately, set `AI_PROVIDER=none` and restart; nothing else depends on it.

## What the model ever sees

Everything sent to the provider passes through `backend/src/modules/assistant/redact.ts`:

- phone numbers become `[phone ending 62]`, emails `[email ending oe]`, and any
  40+ character token/hash `[secret hidden]`;
- coordinates are rounded to 3 decimals (~100 m) so a bus can be placed but a person
  cannot be tracked;
- tool output is capped (8 000 characters of text, 40 array rows, 6 levels deep).

Prompts, replies and the API key are never logged. The operator's own screens still
show real values; only the model sees the masked copy.

## How actions run

The model cannot call the database. It emits a tool call; the server executes the
matching HTTP request against itself (`127.0.0.1:$PORT`) **as the signed-in user**, so
every existing guard applies unchanged: role checks, SACCO membership, entitlement,
payout limits, step-up MFA, idempotency and audit. Paths are restricted to
`/api/v1/…` and can never reach the assistant or provider callbacks.

Tools are grouped by risk:

- **read** – summaries, lists, reconciliation, fleet radar, alerts, ticket lookup;
- **write** – trip status, incident reports, seat holds (booking carries a
  server-generated idempotency key);
- **confirm** – cancel trip, request refund, disburse payout, approve payout.

A `confirm` tool never runs from the model. It creates an `AssistantAction` row and a
confirmation card; the operator presses **Confirm**, which re-submits the real tool
request. Money tools still hit `requireStepUp("finance.disburse")`: with
`MFA_REQUIRED_ROLES` set the request is refused with `428 MFA_STEP_UP_REQUIRED` until
an authenticator code mints a single-use grant, so the assistant can never move money
without both a human press and an MFA code.

Each card is single-use (`PENDING → CONFIRMING → CONFIRMED/FAILED/CANCELLED`) and the
claim is taken with a conditional SQL update, so a double press cannot run a payout
twice. A claim left behind by a crashed request is recorded as `FAILED` with an
"interrupted" note rather than silently released for a second run.

## Roles

| Role | Tools |
| --- | --- |
| CREATOR | platform overview plus SACCO admin tools, payouts |
| SACCO_ADMIN | overview, payments, reconciliation, refunds, alerts, trips, fleet, payouts |
| DISPATCHER | same reads and trip actions, no payouts |
| CONDUCTOR / TURNBOY / INSPECTOR / DRIVER / RELIEF_DRIVER | trips, manifests, incident reports (drivers can move trip status) |
| PASSENGER | trip search, fare quote, own tickets, seat hold, own refund request |

Staff need an ACTIVE membership in the SACCO they are asking about; the Creator works
across SACCOs and passengers only ever touch their own bookings and public discovery.

## Audit and quota

- `ASSISTANT_ACTION_PROPOSED`, `ASSISTANT_ACTION_EXECUTED`, `ASSISTANT_ACTION_FAILED`,
  `ASSISTANT_ACTION_CANCELLED` are written to the audit log (no phone numbers, secrets
  or codes in metadata).
- Each user gets `AI_DAILY_MESSAGES` questions per rolling day; `/chat` is also capped at
  40 requests per 15 minutes per IP with a durable, database-backed limiter.

## Verifying an install

1. Set `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL` and restart the API.
2. Sign in to any app; the **Assistant** button appears bottom-right.
3. Ask a read question ("what needs my attention?") – the answer must match the screen.
4. Ask for a payout; a card with the amount and recipient appears and nothing moves.
5. Press Confirm with `MFA_REQUIRED_ROLES=CREATOR,SACCO_ADMIN`; the authenticator prompt
   appears, and the action only completes after a valid code.
6. `AI_PROVIDER=none` again hides the panel after a page reload.

## Known limits

- Answers depend on the chosen model; the assistant is a convenience layer, not an
  accounting record. Numbers shown by the screens and the ledger remain authoritative.
- The mock-provider tests and the browser walkthroughs cover read tools, the confirm
  gate and the step-up refusal. A live provider answer for every tool is worth a short
  staging pass when the key is first installed.
