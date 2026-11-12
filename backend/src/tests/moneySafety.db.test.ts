/**
 * Database-backed tests for real-money guardrails: payout limits, reserved
 * balances, dual control, one pending M-Pesa payment per booking, idempotent
 * ledger splits, and reconciliation of late successes.
 *
 * Every row uses the `itest-money-` prefix and is removed after the run.
 * Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { HttpError } from "../http/errors.js";
import { approvePayout, assertPayoutAmountAllowed, createPayout, reconcilePayout, startOfPayoutDay } from "../modules/finance/payouts.js";
import { recordPaymentSplitLedger } from "../modules/finance/ledger.js";

const prefix = `itest-money-${randomUUID().slice(0, 8)}`;
const app = supertest(createApp());

let dbAvailable = false;
const saccoIds: string[] = [];
const userIds: string[] = [];
let requesterId = "";
let approverId = "";
let passengerId = "";
let driverUserId = "";
let fixtureSaccoId = "";
let tripId = "";

type EnvKey =
  | "PAYOUT_MODE"
  | "PAYOUT_MAX_PER_TRANSACTION_MINOR"
  | "PAYOUT_DAILY_LIMIT_MINOR"
  | "PAYOUT_APPROVAL_THRESHOLD_MINOR"
  | "MPESA_CONSUMER_KEY"
  | "MPESA_CONSUMER_SECRET"
  | "MPESA_SHORT_CODE"
  | "MPESA_INITIATOR_NAME"
  | "MPESA_SECURITY_CREDENTIAL"
  | "MPESA_B2C_RESULT_URL"
  | "MPESA_B2C_QUEUE_TIMEOUT_URL";
type EnvOverrides = Partial<Pick<typeof env, EnvKey>>;

async function withEnv<T>(overrides: EnvOverrides, run: () => Promise<T>): Promise<T> {
  const keys = Object.keys(overrides) as EnvKey[];
  const saved = keys.map((key) => [key, env[key]] as const);
  Object.assign(env, overrides);
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      (env as Record<EnvKey, unknown>)[key] = value;
    }
  }
}

function livePayoutEnv(approvalThresholdMinor: number): EnvOverrides {
  return {
    PAYOUT_MODE: "live",
    PAYOUT_MAX_PER_TRANSACTION_MINOR: 5_000_000,
    PAYOUT_DAILY_LIMIT_MINOR: 20_000_000,
    PAYOUT_APPROVAL_THRESHOLD_MINOR: approvalThresholdMinor,
    MPESA_CONSUMER_KEY: "itest-consumer-key",
    MPESA_CONSUMER_SECRET: "itest-consumer-secret",
    MPESA_SHORT_CODE: "600000",
    MPESA_INITIATOR_NAME: "itestapi",
    MPESA_SECURITY_CREDENTIAL: "itest-security-credential",
    MPESA_B2C_RESULT_URL: "https://itest.invalid/b2c/result",
    MPESA_B2C_QUEUE_TIMEOUT_URL: "https://itest.invalid/b2c/timeout"
  };
}

function payoutInput(saccoId: string, amountMinor: number, accountType: "VEHICLE_OWNER_PAYOUT" | "DRIVER_DAILY_ALLOWANCE" = "VEHICLE_OWNER_PAYOUT") {
  return {
    saccoId,
    actorId: requesterId,
    phone: "0700000001",
    amountMinor,
    remarks: "ITest payout",
    accountType,
    idempotencyKey: `${prefix}-payout-${randomUUID()}`
  };
}

async function createSacco(label: string): Promise<string> {
  const id = `${prefix}-${label}-${randomUUID().slice(0, 6)}`;
  await prisma.sacco.create({
    data: { id, name: `ITest Money ${label}`, registration: id, active: true, plan: "PREMIUM" }
  });
  saccoIds.push(id);
  return id;
}

async function createBooking(): Promise<{ id: string; tripId: string }> {
  const suffix = randomUUID();
  return prisma.booking.create({
    data: {
      reference: `${prefix}-BK-${suffix}`,
      passengerId,
      tripId,
      seats: 1,
      idempotencyKey: `${prefix}-booking-${suffix}`,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "HELD",
      holdExpiresAt: new Date(Date.now() + 10 * 60_000)
    }
  });
}

async function createPayment(
  bookingId: string,
  overrides: { status?: "PENDING" | "FAILED" | "VERIFIED"; amountMinor?: number; checkoutRequestId?: string } = {}
) {
  const suffix = randomUUID();
  return prisma.payment.create({
    data: {
      bookingId,
      provider: "MPESA",
      ...(overrides.checkoutRequestId ? { checkoutRequestId: overrides.checkoutRequestId } : {}),
      idempotencyKey: `${prefix}-payment-${suffix}`,
      amountMinor: overrides.amountMinor ?? 15000,
      currency: "KES",
      status: overrides.status ?? "PENDING"
    }
  });
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# money safety integration tests skipped: database unavailable");
    return;
  }

  const suffix = randomUUID().slice(0, 8);
  const sacco = await prisma.sacco.create({
    data: { id: `${prefix}-fixture`, name: "ITest Money Fixture", registration: `${prefix}-REG`, active: true, plan: "PREMIUM" }
  });
  saccoIds.push(sacco.id);
  fixtureSaccoId = sacco.id;

  const requester = await prisma.user.create({
    data: { phone: `+254700010${suffix.slice(0, 3)}`, displayName: "ITest Requester", role: "SACCO_ADMIN", passwordHash: "itest" }
  });
  requesterId = requester.id;
  userIds.push(requester.id);

  const approver = await prisma.user.create({
    data: { phone: `+254700020${suffix.slice(0, 3)}`, displayName: "ITest Approver", role: "SACCO_ADMIN", passwordHash: "itest" }
  });
  approverId = approver.id;
  userIds.push(approver.id);

  const passenger = await prisma.user.create({
    data: { phone: `254700030${suffix.slice(0, 3)}`, displayName: "ITest Passenger", role: "PASSENGER", passwordHash: "itest" }
  });
  passengerId = passenger.id;
  userIds.push(passenger.id);

  const driverUser = await prisma.user.create({
    data: { phone: `+254700040${suffix.slice(0, 3)}`, displayName: "ITest Driver", role: "DRIVER", passwordHash: "itest" }
  });
  driverUserId = driverUser.id;
  userIds.push(driverUser.id);

  const driver = await prisma.driver.create({ data: { userId: driverUser.id, licenseNo: `${prefix}-LIC` } });
  const vehicle = await prisma.vehicle.create({
    data: { saccoId: sacco.id, fleetNumber: `${prefix}-FLEET`, plateNumber: "KMT 001A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", active: true }
  });
  const route = await prisma.route.create({
    data: { saccoId: sacco.id, name: "ITest Money Route", origin: "Alpha", destination: "Beta", active: true }
  });
  const trip = await prisma.trip.create({
    data: {
      saccoId: sacco.id,
      routeId: route.id,
      vehicleId: vehicle.id,
      driverId: driver.id,
      status: "SCHEDULED",
      scheduledAt: new Date(Date.now() + 3_600_000)
    }
  });
  tripId = trip.id;
});

after(async () => {
  if (!dbAvailable) {
    await prisma.$disconnect();
    return;
  }
  try {
    const scope = { in: saccoIds };
    await prisma.paymentEvent.deleteMany({ where: { payment: { booking: { trip: { saccoId: scope } } } } });
    await prisma.financialLedgerEntry.deleteMany({ where: { saccoId: scope } });
    const paymentIds = await prisma.payment.findMany({
      where: { booking: { trip: { saccoId: scope } } },
      select: { id: true }
    });
    await prisma.outboxMessage.deleteMany({
      where: { dedupeKey: { in: paymentIds.map((payment) => `ticket-sms:${payment.id}`) } }
    });
    await prisma.payment.deleteMany({ where: { booking: { trip: { saccoId: scope } } } });
    await prisma.booking.deleteMany({ where: { trip: { saccoId: scope } } });
    await prisma.payout.deleteMany({ where: { saccoId: scope } });
    await prisma.trip.deleteMany({ where: { saccoId: scope } });
    await prisma.route.deleteMany({ where: { saccoId: scope } });
    await prisma.vehicle.deleteMany({ where: { saccoId: scope } });
    await prisma.membership.deleteMany({ where: { saccoId: scope } });
    await prisma.sacco.deleteMany({ where: { id: scope } });
    await prisma.driver.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.auditEvent.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  } finally {
    await prisma.$disconnect();
  }
});

test("the payout day boundary is midnight in East Africa Time", () => {
  assert.equal(startOfPayoutDay(new Date("2026-11-10T22:30:00.000Z")).toISOString(), "2026-11-10T21:00:00.000Z");
  assert.equal(startOfPayoutDay(new Date("2026-11-10T20:59:59.999Z")).toISOString(), "2026-11-09T21:00:00.000Z");
});

test("the per-transaction cap rejects oversized amounts", () => {
  const saved = env.PAYOUT_MAX_PER_TRANSACTION_MINOR;
  env.PAYOUT_MAX_PER_TRANSACTION_MINOR = 1_000;
  try {
    assert.throws(
      () => assertPayoutAmountAllowed(1_001),
      (error) => error instanceof HttpError && error.code === "PAYOUT_LIMIT_EXCEEDED"
    );
    assert.doesNotThrow(() => assertPayoutAmountAllowed(1_000));
  } finally {
    env.PAYOUT_MAX_PER_TRANSACTION_MINOR = saved;
  }
});

test("ledger splits post exactly once per payment even when replayed", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const booking = await createBooking();
  const payment = await createPayment(booking.id, { status: "VERIFIED" });

  const post = () => prisma.$transaction((tx) => recordPaymentSplitLedger(tx, {
    saccoId: fixtureSaccoId,
    paymentId: payment.id,
    tripId: booking.tripId,
    vehicleOwnerUserId: null,
    grossAmountMinor: 15000,
    currency: "KES",
    reference: "ITEST-SPLIT"
  }));

  await post();
  await post();

  const entries = await prisma.financialLedgerEntry.findMany({ where: { paymentId: payment.id } });
  assert.equal(entries.length, 3, "a replayed split must not double-credit");
  assert.equal(entries.reduce((sum, entry) => sum + entry.amountMinor, 0), 15000);
  assert.deepEqual(
    entries.map((entry) => entry.accountType).sort(),
    ["PLATFORM_FEE", "SACCO_REVENUE_SHARE", "VEHICLE_OWNER_PAYOUT"]
  );
});

test("only one pending M-Pesa payment can exist per booking", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const booking = await createBooking();
  const first = await createPayment(booking.id, { status: "PENDING" });

  await assert.rejects(
    createPayment(booking.id, { status: "PENDING" }),
    (error) => (error as { code?: string }).code === "P2002"
  );

  await prisma.payment.update({ where: { id: first.id }, data: { status: "FAILED" } });
  const retry = await createPayment(booking.id, { status: "PENDING" });
  assert.ok(retry.id, "a closed attempt must not block a fresh one");
});

test("a late success for a closed payment is flagged for reconciliation, not credited", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const booking = await createBooking();
  const checkoutRequestId = `${prefix}-checkout-${randomUUID()}`;
  const payment = await createPayment(booking.id, { status: "FAILED", checkoutRequestId });

  const callback = {
    Body: {
      stkCallback: {
        MerchantRequestID: `${prefix}-merchant`,
        CheckoutRequestID: checkoutRequestId,
        ResultCode: 0,
        ResultDesc: "The service request is processed successfully.",
        CallbackMetadata: {
          Item: [
            { Name: "Amount", Value: 150 },
            { Name: "MpesaReceiptNumber", Value: `Q${randomUUID().replace(/\D/g, "").slice(0, 8)}` }
          ]
        }
      }
    }
  };

  let request = app.post("/api/v1/payments/mpesa/callback");
  if (env.MPESA_CALLBACK_TOKEN) request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  const response = await request.send(callback);
  assert.equal(response.status, 200, JSON.stringify(response.body));

  const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  assert.equal(stored.status, "FAILED", "a closed attempt must not be silently verified");
  assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: payment.id } }), 0);
  assert.equal(
    await prisma.paymentEvent.count({
      where: { paymentId: payment.id, eventType: "RECONCILIATION_REQUIRED" }
    }),
    1
  );
});

test("live owner payouts cannot exceed the unremitted split balance", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const saccoId = await createSacco("balance");

  await withEnv(livePayoutEnv(500_000), async () => {
    await assert.rejects(
      createPayout(payoutInput(saccoId, 100_000)),
      (error) => error instanceof HttpError && error.code === "PAYOUT_INSUFFICIENT_BALANCE"
    );

    await prisma.financialLedgerEntry.create({
      data: { saccoId, accountType: "VEHICLE_OWNER_PAYOUT", amountMinor: 1_000_000, currency: "KES", reference: `${prefix}-credit` }
    });

    const created = await createPayout(payoutInput(saccoId, 600_000));
    assert.equal(created.payout.status, "PENDING");
    assert.equal(created.payout.approvalRequired, true, "amounts at or above the threshold need two administrators");
    assert.equal(created.payout.conversationId, null, "an unapproved payout is never sent to M-Pesa");
    assert.equal(await prisma.auditEvent.count({ where: { action: "PAYOUT_APPROVAL_REQUESTED", entityId: created.payout.id } }), 1);

    // 600,000 is reserved by the pending payout, leaving 400,000.
    await assert.rejects(
      createPayout(payoutInput(saccoId, 500_000)),
      (error) => error instanceof HttpError && error.code === "PAYOUT_INSUFFICIENT_BALANCE"
    );
  });
});

test("a large live payout needs a different administrator to approve it", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const saccoId = await createSacco("approval");

  await withEnv(livePayoutEnv(500_000), async () => {
    await prisma.financialLedgerEntry.create({
      data: { saccoId, accountType: "VEHICLE_OWNER_PAYOUT", amountMinor: 2_000_000, currency: "KES", reference: `${prefix}-approval-credit` }
    });
    const created = await createPayout(payoutInput(saccoId, 750_000));

    await assert.rejects(
      approvePayout({ saccoId, payoutId: created.payout.id, actorId: requesterId }, async (payout) => payout),
      (error) => error instanceof HttpError && error.code === "PAYOUT_SELF_APPROVAL_FORBIDDEN"
    );
    await assert.rejects(
      reconcilePayout({ saccoId, payoutId: created.payout.id, actorId: approverId, resolution: "PAID", note: "No approval yet" }),
      (error) => error instanceof HttpError && error.code === "PAYOUT_APPROVAL_REQUIRED"
    );

    let submittedId: string | undefined;
    const approved = await approvePayout({ saccoId, payoutId: created.payout.id, actorId: approverId }, async (payout) => {
      submittedId = payout.id;
      return payout;
    });
    assert.equal(approved.approvedById, approverId);
    assert.equal(submittedId, created.payout.id);

    const stored = await prisma.payout.findUniqueOrThrow({ where: { id: created.payout.id } });
    assert.equal(stored.approvedById, approverId);
    assert.ok(stored.approvedAt);
    assert.equal(await prisma.auditEvent.count({ where: { action: "PAYOUT_APPROVED", entityId: stored.id } }), 1);

    await assert.rejects(
      approvePayout({ saccoId, payoutId: created.payout.id, actorId: approverId }, async (payout) => payout),
      (error) => error instanceof HttpError && error.code === "PAYOUT_ALREADY_APPROVED"
    );
  });
});

test("the daily limit blocks the next payout once the day is used up", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const saccoId = await createSacco("daily");

  await withEnv({ PAYOUT_MODE: "simulated", PAYOUT_MAX_PER_TRANSACTION_MINOR: 100_000, PAYOUT_DAILY_LIMIT_MINOR: 100_000, PAYOUT_APPROVAL_THRESHOLD_MINOR: 2_500_000 }, async () => {
    const first = await createPayout(payoutInput(saccoId, 60_000));
    assert.equal(first.payout.status, "PAID");

    await assert.rejects(
      createPayout(payoutInput(saccoId, 50_000)),
      (error) => error instanceof HttpError && error.code === "PAYOUT_DAILY_LIMIT_EXCEEDED"
    );
  });
});

test("the per-transaction cap is enforced by the service, not only the schema", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const saccoId = await createSacco("cap");

  await withEnv({ PAYOUT_MODE: "simulated", PAYOUT_MAX_PER_TRANSACTION_MINOR: 100_000, PAYOUT_DAILY_LIMIT_MINOR: 200_000, PAYOUT_APPROVAL_THRESHOLD_MINOR: 2_500_000 }, async () => {
    await assert.rejects(
      createPayout(payoutInput(saccoId, 100_001)),
      (error) => error instanceof HttpError && error.code === "PAYOUT_LIMIT_EXCEEDED"
    );
    const accepted = await createPayout(payoutInput(saccoId, 100_000));
    assert.equal(accepted.payout.status, "PAID");
  });
});
