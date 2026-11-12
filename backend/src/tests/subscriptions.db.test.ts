/**
 * Database-backed Premium subscription tests: tier pricing, peak-vehicle snapshots,
 * M-Pesa checkout idempotency, callback verification, manual grants, and expiry.
 *
 * Rows use the `itest-sub-` prefix and are removed after the run. The Daraja HTTP
 * layer is stubbed, so no real M-Pesa request leaves the process. Skipped when
 * PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type supertest from "supertest";
import type { StkQueryResult } from "../modules/payments/provider.js";

// These must be set before the env module is first evaluated.
process.env.NODE_ENV = "test";
process.env.MFA_REQUIRED_ROLES = "";
process.env.MPESA_ENVIRONMENT = "sandbox";
process.env.MPESA_CONSUMER_KEY = "itest-subscription-consumer-key";
process.env.MPESA_CONSUMER_SECRET = "itest-subscription-consumer-secret";
process.env.MPESA_SHORT_CODE = "654321";
process.env.MPESA_PASSKEY = "itest-subscription-passkey";
process.env.MPESA_CALLBACK_URL = "https://api.example.test/api/v1/payments/mpesa/callback";
process.env.MPESA_CALLBACK_TOKEN = "itest-subscription-callback-token";
process.env.SUBSCRIPTION_CALLBACK_URL = "https://api.example.test/api/v1/subscriptions/mpesa/callback";
process.env.SUBSCRIPTION_CALLBACK_TOKEN = "itest-subscription-callback-token";

const prefix = `itest-sub-${randomUUID().slice(0, 8)}`;
const password = "Subscription-Test-Passw0rd!";
const callbackToken = "itest-subscription-callback-token";

let app: ReturnType<typeof supertest>;
let db: typeof import("../db/prisma.js").prisma;
let dbAvailable = false;

const saccoIds: string[] = [];
const userIds: string[] = [];
const subscriptionIds: string[] = [];
const routeIds: string[] = [];
let saccoA = "";
let saccoCovered = "";
let saccoExpiring = "";
let saccoGrandfathered = "";
let saccoRejected = "";
let creatorToken = "";
let driverToken = "";
let conductorToken = "";
let reliefToken = "";
let routeId = "";
let fromStageId = "";
let toStageId = "";

const stkRequests: Array<{ amount: number; accountReference: string; callbackUrl: string }> = [];
let stkCounter = 0;
let stkRejection: { status: number; body: unknown } | null = null;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

async function login(phone: string): Promise<string> {
  const res = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  return res.body.data.accessToken as string;
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function callbackBody(checkoutRequestId: string, resultCode: number, amount?: number, receipt?: string, resultDesc = "Request processed") {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: `itest-merchant-${checkoutRequestId}`,
        CheckoutRequestID: checkoutRequestId,
        ResultCode: resultCode,
        ResultDesc: resultDesc,
        ...(resultCode === 0
          ? {
              CallbackMetadata: {
                Item: [
                  { Name: "Amount", Value: amount ?? 0 },
                  { Name: "MpesaReceiptNumber", Value: receipt ?? "" },
                  { Name: "PhoneNumber", Value: "254712345678" }
                ]
              }
            }
          : {})
      }
    }
  };
}

async function createSacco(label: string, plan: "BASIC" | "PREMIUM" = "BASIC") {
  const sacco = await db.sacco.create({
    data: { id: `${prefix}-${label}`, name: `ITest Subscription ${label}`, registration: `${prefix}-${label}-REG`.toUpperCase(), active: true, plan }
  });
  saccoIds.push(sacco.id);
  return sacco.id;
}

async function insertSubscription(input: {
  saccoId: string;
  status: "PENDING" | "ACTIVE" | "EXPIRED" | "CANCELLED";
  checkoutRequestId?: string;
  expiresAt?: Date;
  startsAt?: Date;
  amountMinor?: number;
  source?: "MPESA" | "MANUAL";
}) {
  const now = new Date();
  const row = await db.subscription.create({
    data: {
      saccoId: input.saccoId,
      source: input.source ?? "MPESA",
      status: input.status,
      vehiclePeak: 10,
      amountMinor: input.amountMinor ?? 1_000_000,
      termDays: 30,
      idempotencyKey: `itest:${randomUUID()}`,
      ...(input.checkoutRequestId ? { checkoutRequestId: input.checkoutRequestId } : {}),
      ...(input.startsAt ? { startsAt: input.startsAt } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : { ...(input.status === "ACTIVE" ? { startsAt: now, expiresAt: new Date(now.getTime() + 30 * 86_400_000) } : {}) })
    }
  });
  subscriptionIds.push(row.id);
  return row;
}

before(async () => {
  ({ prisma: db } = await import("../db/prisma.js"));
  const { createApp } = await import("../app.js");
  const supertestModule = await import("supertest");
  app = supertestModule.default(createApp());
  try {
    await db.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.log("# subscription integration tests skipped: database unavailable");
    return;
  }

  // Stub only the Daraja endpoints; anything else is a programming error.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/oauth/v1/generate")) return json({ access_token: "itest-access-token", expires_in: "3599" });
    if (url.includes("/mpesa/stkpush/v1/processrequest")) {
      if (stkRejection) {
        return new Response(JSON.stringify(stkRejection.body), { status: stkRejection.status, headers: { "content-type": "application/json" } });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { Amount: number; AccountReference: string; CallBackURL: string };
      stkCounter += 1;
      stkRequests.push({ amount: body.Amount, accountReference: body.AccountReference, callbackUrl: body.CallBackURL });
      return json({
        MerchantRequestID: `itest-merchant-${stkCounter}`,
        CheckoutRequestID: `ws_CO_ITEST_${prefix}_${stkCounter}`,
        ResponseCode: "0",
        ResponseDescription: "Success. Request accepted for processing"
      });
    }
    throw new Error(`Unexpected outbound request in subscription test: ${url}`);
  }) as typeof fetch;

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const digits = () => randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0");

  const creator = await db.user.create({
    data: { id: `${prefix}-creator`, phone: `+254788${digits()}`, displayName: "ITest Subscription Creator", role: "CREATOR", passwordHash }
  });
  const driver = await db.user.create({
    data: { id: `${prefix}-driver`, phone: `+254787${digits()}`, displayName: "ITest Subscription Driver", role: "DRIVER", passwordHash }
  });
  const conductor = await db.user.create({
    data: { id: `${prefix}-conductor`, phone: `+254786${digits()}`, displayName: "ITest Subscription Conductor", role: "CONDUCTOR", passwordHash }
  });
  const relief = await db.user.create({
    data: { id: `${prefix}-relief`, phone: `+254785${digits()}`, displayName: "ITest Subscription Relief", role: "RELIEF_DRIVER", passwordHash }
  });
  userIds.push(creator.id, driver.id, conductor.id, relief.id);

  saccoA = await createSacco("fleet");
  saccoCovered = await createSacco("covered", "PREMIUM");
  saccoExpiring = await createSacco("expiry", "PREMIUM");
  saccoGrandfathered = await createSacco("legacy", "PREMIUM");
  saccoRejected = await createSacco("rejected");
  for (const userId of [driver.id, conductor.id, relief.id]) {
    await db.membership.create({ data: { userId, saccoId: saccoA, status: "ACTIVE" } });
  }

  const route = await db.route.create({ data: { id: `${prefix}-route`, saccoId: saccoA, name: "ITest Subscription Route", origin: "Alpha", destination: "Beta", active: true } });
  routeIds.push(route.id);
  routeId = route.id;
  const stageA = await db.stage.create({ data: { id: `${prefix}-stage-a`, routeId, name: "Alpha", sequence: 1 } });
  const stageB = await db.stage.create({ data: { id: `${prefix}-stage-b`, routeId, name: "Beta", sequence: 2 } });
  fromStageId = stageA.id;
  toStageId = stageB.id;

  creatorToken = await login(creator.phone);
  driverToken = await login(driver.phone);
  conductorToken = await login(conductor.phone);
  reliefToken = await login(relief.phone);
});

after(async () => {
  if (!dbAvailable) {
    await db?.$disconnect().catch(() => undefined);
    return;
  }
  try {
    const saccoScope = { in: saccoIds };
    await db.paymentEvent.deleteMany({ where: { providerEventId: { contains: prefix } } });
    await db.auditEvent.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: subscriptionIds } }] } });
    await db.subscription.deleteMany({ where: { saccoId: saccoScope } });
    await db.fleetSnapshot.deleteMany({ where: { saccoId: saccoScope } });
    await db.fareRule.deleteMany({ where: { routeId: { in: routeIds } } });
    await db.stage.deleteMany({ where: { routeId: { in: routeIds } } });
    await db.route.deleteMany({ where: { id: { in: routeIds } } });
    await db.vehicle.deleteMany({ where: { saccoId: saccoScope } });
    await db.membership.deleteMany({ where: { saccoId: saccoScope } });
    await db.session.deleteMany({ where: { userId: { in: userIds } } });
    await db.sacco.deleteMany({ where: { id: saccoScope } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
  } finally {
    await db.$disconnect();
  }
});

test("a new SACCO sees the minimum price and no subscription history", async () => {
  if (!dbAvailable) return;
  const res = await app.get(`/api/v1/saccos/${saccoA}/subscription`).set(auth(creatorToken));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const summary = res.body.data;
  assert.equal(summary.status, "NONE");
  assert.equal(summary.plan, "BASIC");
  assert.equal(summary.priceMinor, 1_000_000);
  assert.equal(summary.activeVehicles, 0);
  assert.equal(summary.tiers.length, 3);
  assert.equal(summary.orders.length, 0);
  assert.equal(summary.mpesaReady, true, "platform credentials are stubbed and configured");
  assert.equal(res.body.data.pending, null);
});

test("fleet snapshots keep the month's high-water mark when vehicles are retired", async () => {
  if (!dbAvailable) return;
  const { captureFleetPeak, peakActiveVehicles, activeVehicleCount } = await import("../modules/billing/fleetPeak.js");
  const created: string[] = [];
  for (let index = 0; index < 26; index += 1) {
    const vehicle = await db.vehicle.create({
      data: { saccoId: saccoA, fleetNumber: `${prefix}-V${index}`, plateNumber: `KIT ${String(100 + index)}A`, capacity: 14, vehicleClass: "FOURTEEN_SEATER", active: true }
    });
    created.push(vehicle.id);
  }
  assert.equal(await captureFleetPeak(saccoA), 26);
  await db.vehicle.updateMany({ where: { id: { in: created.slice(0, 23) } }, data: { active: false } });
  assert.equal(await activeVehicleCount(saccoA), 3);
  assert.equal(await captureFleetPeak(saccoA), 3, "capture returns the live count");
  const snapshot = await db.fleetSnapshot.findFirst({ where: { saccoId: saccoA }, orderBy: { day: "desc" } });
  assert.equal(snapshot?.activeVehicles, 26, "a snapshot never shrinks");
  assert.equal(await peakActiveVehicles(saccoA), 26);

  const res = await app.get(`/api/v1/saccos/${saccoA}/subscription`).set(auth(creatorToken));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.peakVehicles, 26);
  assert.equal(res.body.data.priceMinor, 1_500_000, "26-vehicle peak bills the 25–49 band");
});

test("checkout reuses a pending order and a repeated idempotency key", async () => {
  if (!dbAvailable) return;
  const key = `${prefix}-checkout-${randomUUID()}`;
  const first = await app.post(`/api/v1/saccos/${saccoA}/subscription/checkout`).set(auth(creatorToken)).send({ phone: "+254712345678", idempotencyKey: key });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(first.body.data.status, "PENDING");
  assert.equal(first.body.data.amountMinor, 1_500_000);
  assert.equal(first.body.data.vehiclePeak, 26);
  assert.match(first.body.data.phoneMasked, /^2547\*\*\*78$/);
  subscriptionIds.push(first.body.data.id);
  assert.equal(stkRequests.at(-1)?.amount, 15_000, "Daraja receives whole shillings");
  assert.ok((stkRequests.at(-1)?.accountReference ?? "").length <= 12);
  assert.match(stkRequests.at(-1)?.callbackUrl ?? "", /token=itest-subscription-callback-token/);

  const repeat = await app.post(`/api/v1/saccos/${saccoA}/subscription/checkout`).set(auth(creatorToken)).send({ phone: "+254712345678", idempotencyKey: key });
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
  assert.equal(repeat.body.idempotent, true);
  assert.equal(repeat.body.data.id, first.body.data.id);

  const concurrent = await app.post(`/api/v1/saccos/${saccoA}/subscription/checkout`).set(auth(creatorToken)).send({ phone: "+254712345678", idempotencyKey: `${prefix}-second-${randomUUID()}` });
  assert.equal(concurrent.status, 202, JSON.stringify(concurrent.body));
  assert.equal(concurrent.body.idempotent, true);
  assert.equal(concurrent.body.data.id, first.body.data.id, "a live pending order blocks a second STK prompt");

  const stored = await db.subscription.findUniqueOrThrow({ where: { id: first.body.data.id } });
  assert.ok(stored.checkoutRequestId, "the STK checkout ID is stored for callback matching");
  assert.equal(stored.phone, "254712345678", "the payer number is stored normalized");
});

test("a Daraja rejection surfaces the provider error instead of a generic failure", async () => {
  if (!dbAvailable) return;
  stkRejection = { status: 400, body: { requestId: "itest-request", errorCode: "400.002.02", errorMessage: "Bad Request - Invalid CallBackURL" } };
  try {
    const res = await app.post(`/api/v1/saccos/${saccoRejected}/subscription/checkout`).set(auth(creatorToken)).send({ phone: "+254712345678", idempotencyKey: `${prefix}-reject-${randomUUID()}` });
    assert.equal(res.status, 502, JSON.stringify(res.body));
    assert.match(res.body.error.message, /Invalid CallBackURL/);
    assert.match(res.body.error.message, /400\.002\.02/);
  } finally {
    stkRejection = null;
  }
  const stored = await db.subscription.findFirstOrThrow({ where: { saccoId: saccoRejected }, orderBy: { createdAt: "desc" } });
  subscriptionIds.push(stored.id);
  assert.equal(stored.status, "CANCELLED");
  assert.match(stored.failureReason ?? "", /Invalid CallBackURL/);
});

test("callback authentication, amount checks, activation, and replay", async () => {
  if (!dbAvailable) return;
  const pending = await db.subscription.findFirstOrThrow({ where: { saccoId: saccoA, status: "PENDING" }, orderBy: { createdAt: "desc" } });
  subscriptionIds.push(pending.id);
  const checkoutRequestId = pending.checkoutRequestId;
  assert.ok(checkoutRequestId);

  const unauthorized = await app.post("/api/v1/subscriptions/mpesa/callback?token=wrong-token").send(callbackBody(checkoutRequestId, 0, 15_000, "QITEST000"));
  assert.equal(unauthorized.status, 401);

  const wrongAmount = await app.post(`/api/v1/subscriptions/mpesa/callback?token=${callbackToken}`).send(callbackBody(checkoutRequestId, 0, 100, "QITESTBAD"));
  assert.equal(wrongAmount.status, 200, JSON.stringify(wrongAmount.body));
  assert.equal((await db.subscription.findUniqueOrThrow({ where: { id: pending.id } })).status, "PENDING");
  const reconciliation = await db.paymentEvent.findFirstOrThrow({ where: { providerEventId: { contains: checkoutRequestId } } });
  assert.equal(reconciliation.eventType, "RECONCILIATION_REQUIRED");
  assert.equal(reconciliation.paymentId, null);

  const success = await app.post(`/api/v1/subscriptions/mpesa/callback?token=${callbackToken}`).send(callbackBody(checkoutRequestId, 0, 15_000, "QITEST001"));
  assert.equal(success.status, 200, JSON.stringify(success.body));
  const activated = await db.subscription.findUniqueOrThrow({ where: { id: pending.id } });
  assert.equal(activated.status, "ACTIVE");
  assert.equal(activated.providerRef, "QITEST001");
  assert.ok(activated.startsAt && activated.expiresAt);
  const termMs = activated.expiresAt!.getTime() - activated.startsAt!.getTime();
  assert.equal(termMs, 30 * 86_400_000);
  assert.ok(Math.abs(activated.startsAt!.getTime() - Date.now()) < 60_000);
  assert.equal((await db.sacco.findUniqueOrThrow({ where: { id: saccoA } })).plan, "PREMIUM");

  const summary = await app.get(`/api/v1/saccos/${saccoA}/subscription`).set(auth(creatorToken));
  assert.equal(summary.body.data.status, "ACTIVE");
  assert.equal(summary.body.data.activeUntil, activated.expiresAt!.toISOString());
  assert.equal(summary.body.data.grandfathered, false);

  const replay = await app.post(`/api/v1/subscriptions/mpesa/callback?token=${callbackToken}`).send(callbackBody(checkoutRequestId, 0, 15_000, "QITEST001"));
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  const afterReplay = await db.subscription.findUniqueOrThrow({ where: { id: pending.id } });
  assert.equal(afterReplay.expiresAt!.toISOString(), activated.expiresAt!.toISOString(), "a replayed callback never extends the term");
  assert.equal(await db.subscription.count({ where: { saccoId: saccoA, status: "ACTIVE" } }), 1);
});

test("a failed STK callback cancels the order without activating Premium", async () => {
  if (!dbAvailable) return;
  const row = await insertSubscription({ saccoId: saccoCovered, status: "PENDING", checkoutRequestId: `ws_CO_ITEST_${prefix}_FAIL` });
  const res = await app.post(`/api/v1/subscriptions/mpesa/callback?token=${callbackToken}`).send(callbackBody(row.checkoutRequestId!, 1032, undefined, undefined, "Request cancelled by user"));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const stored = await db.subscription.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(stored.status, "CANCELLED");
  assert.equal(stored.failureReason, "Request cancelled by user");
  assert.equal((await db.subscription.count({ where: { saccoId: saccoCovered, status: "ACTIVE" } })), 0);
});

test("a late success on an expired order still activates the paid term", async () => {
  if (!dbAvailable) return;
  const row = await insertSubscription({ saccoId: saccoCovered, status: "CANCELLED", checkoutRequestId: `ws_CO_ITEST_${prefix}_LATE` });
  const res = await app.post(`/api/v1/subscriptions/mpesa/callback?token=${callbackToken}`).send(callbackBody(row.checkoutRequestId!, 0, 10_000, "QITESTLATE"));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const stored = await db.subscription.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(stored.status, "ACTIVE");
  const audit = await db.auditEvent.findFirstOrThrow({ where: { action: "SUBSCRIPTION_ACTIVATED", entityId: row.id } });
  assert.equal((audit.metadata as { latePayment?: boolean }).latePayment, true);
});

test("a platform grant extends the active term instead of overlapping it", async () => {
  if (!dbAvailable) return;
  const before = await db.subscription.findFirstOrThrow({ where: { saccoId: saccoA, status: "ACTIVE" } });
  const res = await app.post(`/api/v1/saccos/${saccoA}/subscription/grant`).set(auth(creatorToken)).send({ note: "Launch waiver", vehiclePeak: 30 });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  subscriptionIds.push(res.body.data.order.id);
  const order = res.body.data.order;
  assert.equal(order.source, "MANUAL");
  assert.equal(order.status, "ACTIVE");
  assert.equal(order.amountMinor, 1_500_000, "a 30-vehicle grant prices at the 25–49 band");
  assert.equal(order.startsAt, before.expiresAt!.toISOString());
  assert.equal(order.expiresAt, new Date(before.expiresAt!.getTime() + 30 * 86_400_000).toISOString());
  assert.equal(res.body.data.summary.activeUntil, order.expiresAt);

  const invalid = await app.post(`/api/v1/saccos/${saccoA}/subscription/grant`).set(auth(creatorToken)).send({ note: "x" });
  assert.equal(invalid.status, 400, "grants must carry a note");
});

test("expiry downgrades only SACCOs left without cover and never touches grandfathered Premium", async () => {
  if (!dbAvailable) return;
  const { expireLapsedSubscriptions, cancelStaleSubscriptionOrders } = await import("../modules/billing/expiry.js");
  const now = new Date();

  const lapsed = await insertSubscription({ saccoId: saccoExpiring, status: "ACTIVE", startsAt: new Date(now.getTime() - 60 * 86_400_000), expiresAt: new Date(now.getTime() - 86_400_000) });
  const stillCovered = await insertSubscription({ saccoId: saccoExpiring, status: "ACTIVE", startsAt: now, expiresAt: new Date(now.getTime() + 20 * 86_400_000) });

  const result = await expireLapsedSubscriptions(now);
  assert.ok(result.expired >= 1);
  assert.equal((await db.subscription.findUniqueOrThrow({ where: { id: lapsed.id } })).status, "EXPIRED");
  assert.equal((await db.subscription.findUniqueOrThrow({ where: { id: stillCovered.id } })).status, "ACTIVE");
  assert.equal((await db.sacco.findUniqueOrThrow({ where: { id: saccoExpiring } })).plan, "PREMIUM", "a live renewal keeps Premium");

  // Let the renewal lapse too; the next sweep must drop the SACCO to BASIC.
  await db.subscription.update({ where: { id: stillCovered.id }, data: { expiresAt: new Date(now.getTime() - 60_000) } });
  const downgraded = await expireLapsedSubscriptions(now);
  assert.ok(downgraded.downgraded >= 1);
  assert.equal((await db.subscription.findUniqueOrThrow({ where: { id: stillCovered.id } })).status, "EXPIRED");
  assert.equal((await db.sacco.findUniqueOrThrow({ where: { id: saccoExpiring } })).plan, "BASIC");

  const grandfathered = await app.get(`/api/v1/saccos/${saccoGrandfathered}/subscription`).set(auth(creatorToken));
  assert.equal(grandfathered.body.data.status, "ACTIVE");
  assert.equal(grandfathered.body.data.grandfathered, true);
  assert.equal(grandfathered.body.data.activeUntil, null);
  await expireLapsedSubscriptions(now);
  assert.equal((await db.sacco.findUniqueOrThrow({ where: { id: saccoGrandfathered } })).plan, "PREMIUM", "a plan with no subscription row is never swept");

  const abandoned = await insertSubscription({ saccoId: saccoGrandfathered, status: "PENDING" });
  await db.subscription.update({ where: { id: abandoned.id }, data: { createdAt: new Date(now.getTime() - 20 * 60_000) } });
  assert.ok((await cancelStaleSubscriptionOrders(now)).cancelled >= 1);
  assert.equal((await db.subscription.findUniqueOrThrow({ where: { id: abandoned.id } })).status, "CANCELLED");
});

test("a stale Premium order is checked with Daraja before it is cancelled", async () => {
  if (!dbAvailable) return;
  const { cancelStaleSubscriptionOrders } = await import("../modules/billing/expiry.js");
  const now = new Date();
  const staleAt = new Date(now.getTime() - 20 * 60_000);

  const terminal = await insertSubscription({ saccoId: saccoA, status: "PENDING", checkoutRequestId: `ws_CO_${randomUUID().replace(/-/g, "")}` });
  const paid = await insertSubscription({ saccoId: saccoA, status: "PENDING", checkoutRequestId: `ws_CO_${randomUUID().replace(/-/g, "")}` });
  const unqueryable = await insertSubscription({ saccoId: saccoA, status: "PENDING", checkoutRequestId: `ws_CO_${randomUUID().replace(/-/g, "")}` });
  await db.subscription.updateMany({
    where: { id: { in: [terminal.id, paid.id, unqueryable.id] } },
    data: { createdAt: staleAt }
  });

  const outcomes = new Map<string, StkQueryResult | null>([
    [terminal.checkoutRequestId!, { outcome: "TERMINAL_FAILURE", resultCode: 1032, description: "Request cancelled by user" }],
    [paid.checkoutRequestId!, { outcome: "SUCCESS", resultCode: 0, description: "The transaction has been completed successfully" }],
    [unqueryable.checkoutRequestId!, null]
  ]);
  const result = await cancelStaleSubscriptionOrders(now, 15 * 60_000, async (id) => outcomes.get(id) ?? null);
  assert.ok(result.reconciliation >= 2, "a paid or unreadable order is flagged for an operator");

  const terminalRow = await db.subscription.findUniqueOrThrow({ where: { id: terminal.id } });
  assert.equal(terminalRow.status, "CANCELLED");
  assert.match(terminalRow.failureReason ?? "", /cancelled by user/i);

  const paidRow = await db.subscription.findUniqueOrThrow({ where: { id: paid.id } });
  assert.equal(paidRow.status, "CANCELLED");
  assert.match(paidRow.failureReason ?? "", /Reconcile/);
  const audit = await db.auditEvent.findFirstOrThrow({ where: { action: "SUBSCRIPTION_RECONCILIATION_REQUIRED", entityId: paid.id } });
  assert.equal((audit.metadata as { outcome?: string }).outcome, "SUCCESS");

  const unqueryableRow = await db.subscription.findUniqueOrThrow({ where: { id: unqueryable.id } });
  assert.equal(unqueryableRow.status, "CANCELLED");
  assert.match(unqueryableRow.failureReason ?? "", /Reconcile/);
});

test("drivers and relief drivers can set the fare; conductors cannot", async () => {
  if (!dbAvailable) return;
  const fare = { fromStageId, toStageId, amountMinor: 15_000, currency: "KES", daysOfWeek: [0, 1, 2, 3, 4, 5, 6] };

  const driverFare = await app.post(`/api/v1/saccos/${saccoA}/routes/${routeId}/fares`).set(auth(driverToken)).send(fare);
  assert.equal(driverFare.status, 201, JSON.stringify(driverFare.body));
  assert.equal(driverFare.body.data.amountMinor, 15_000);

  const quote = await app.get(`/api/v1/saccos/${saccoA}/routes/${routeId}/fares/quote?fromStageId=${fromStageId}&toStageId=${toStageId}`).set(auth(driverToken));
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  assert.equal(quote.body.data.currentFare.amountMinor, 15_000, "the driver's fare is the one quoted for sale");

  const reliefFare = await app.post(`/api/v1/saccos/${saccoA}/routes/${routeId}/fares`).set(auth(reliefToken)).send({ ...fare, amountMinor: 20_000 });
  assert.equal(reliefFare.status, 201, JSON.stringify(reliefFare.body));

  const conductorFare = await app.post(`/api/v1/saccos/${saccoA}/routes/${routeId}/fares`).set(auth(conductorToken)).send({ ...fare, amountMinor: 5_000 });
  assert.equal(conductorFare.status, 403, "conductors sell at the set fare but cannot change it");
});
