/**
 * Database-backed integration tests.
 *
 * These run against the real PostgreSQL database configured via DATABASE_URL
 * and exercise the actual HTTP API through supertest.
 *
 * They are skipped automatically when the database is unreachable, so
 * `pnpm test` still passes on machines without a database (CI, fresh clones).
 *
 * Safety: all rows created here use the `itest-` id/phone prefix and are
 * removed again after the run. The seed demo data is never touched.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { env } from "../config/env.js";

const app = supertest(createApp());

let dbAvailable = false;
const password = "IntegrationTest-Passw0rd!";
let integrationSaccoId: string | undefined;
let integrationOtherSaccoId: string | undefined;
const integrationUserIds: string[] = [];
const integrationPaymentEventIds: string[] = [];

interface Admin { id: string; phone: string; token: string }
const admin: Partial<Admin> = {};
const otherAdmin: Partial<Admin> = {};
const passenger: Partial<Admin> = {};
const world: Record<string, string> = {};

async function login(phone: string): Promise<string> {
  const res = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(res.status, 200, `login failed for ${phone}: ${JSON.stringify(res.body)}`);
  return res.body.data.accessToken as string;
}

function postStkCallback(payload: object) {
  let request = app.post("/api/v1/payments/mpesa/callback");
  if (env.MPESA_CALLBACK_TOKEN) {
    request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  }
  return request.send(payload);
}

interface CallbackScope { saccoId: string; token: string }

function callbackQuery(scope?: CallbackScope): string {
  return scope ? `?saccoId=${encodeURIComponent(scope.saccoId)}&token=${encodeURIComponent(scope.token)}` : "";
}

function postC2bConfirmation(payload: object, scope?: CallbackScope) {
  let request = app.post(`/api/v1/payments/mpesa/c2b/confirmation${callbackQuery(scope)}`);
  if (env.MPESA_CALLBACK_TOKEN) {
    request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  }
  return request.send(payload);
}

function postC2bValidation(payload: object, scope?: CallbackScope) {
  let request = app.post(`/api/v1/payments/mpesa/c2b/validation${callbackQuery(scope)}`);
  if (env.MPESA_CALLBACK_TOKEN) {
    request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  }
  return request.send(payload);
}

function postB2cResult(payload: object) {
  let request = app.post("/api/v1/payments/mpesa/b2c/result");
  if (env.MPESA_CALLBACK_TOKEN) {
    request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  }
  return request.send(payload);
}

function postB2cTimeout(payload: object) {
  let request = app.post("/api/v1/payments/mpesa/b2c/timeout");
  if (env.MPESA_CALLBACK_TOKEN) {
    request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  }
  return request.send(payload);
}

async function withPayoutMode<T>(mode: "disabled" | "simulated" | "live", run: () => Promise<T>): Promise<T> {
  const previous = env.PAYOUT_MODE;
  env.PAYOUT_MODE = mode;
  try {
    return await run();
  } finally {
    env.PAYOUT_MODE = previous;
  }
}

async function createPendingPayout(input?: { amountMinor?: number; status?: "PENDING" | "RECONCILIATION_REQUIRED" }) {
  const suffix = randomUUID();
  return prisma.payout.create({
    data: {
      saccoId: world.saccoId!,
      requestedById: admin.id!,
      provider: "MPESA_B2C",
      mode: "LIVE",
      accountType: "VEHICLE_OWNER_PAYOUT",
      phone: "+254700000001",
      amountMinor: input?.amountMinor ?? 50000,
      remarks: "ITest owner payout",
      status: input?.status ?? "PENDING",
      idempotencyKey: `itest-payout-${suffix}`,
      conversationId: `itest-conv-${suffix}`,
      originatorConversationId: `itest-orig-${suffix}`
    }
  });
}

function b2cResultPayload(input: {
  payout: { conversationId: string | null; originatorConversationId: string | null };
  amountKes: number;
  resultCode?: number;
}) {
  const transactionId = `ITESTB2C${randomUUID().replace(/\D/g, "").slice(0, 12).padEnd(12, "0")}`;
  const providerEventId = `b2c:${transactionId}`;
  integrationPaymentEventIds.push(providerEventId);
  return {
    providerEventId,
    payload: {
      Result: {
        ResultCode: input.resultCode ?? 0,
        ResultDesc: input.resultCode ? "The service request failed" : "The service request is processed successfully.",
        TransactionID: transactionId,
        ConversationID: input.payout.conversationId,
        OriginatorConversationID: input.payout.originatorConversationId,
        ResultParameters: {
          ResultParameter: [
            { Key: "TransactionAmount", Value: input.amountKes },
            { Key: "TransactionReceipt", Value: transactionId }
          ]
        }
      }
    }
  };
}

async function createStkCallbackFixture() {
  const suffix = randomUUID();
  const checkoutRequestId = `itest-checkout-${suffix}`;
  const booking = await prisma.booking.create({
    data: {
      reference: `ITEST-CB-${suffix}`,
      passengerId: passenger.id!,
      tripId: world.tripId!,
      seats: 1,
      idempotencyKey: `itest-callback-booking-${suffix}`,
      fromStageId: world.stageAId!,
      toStageId: world.stageBId!,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "HELD",
      holdExpiresAt: new Date(Date.now() + 10 * 60_000)
    }
  });
  const payment = await prisma.payment.create({
    data: {
      bookingId: booking.id,
      provider: "MPESA",
      checkoutRequestId,
      idempotencyKey: `itest-callback-payment-${suffix}`,
      amountMinor: 15000,
      currency: "KES",
      status: "PENDING"
    }
  });
  const receipt = `Q${suffix.replace(/\D/g, "").slice(0, 8).padEnd(8, "0")}`;
  const providerEventId = `mpesa:${checkoutRequestId}:0:${receipt}`;
  integrationPaymentEventIds.push(providerEventId);
  return { booking, payment, checkoutRequestId, receipt, providerEventId };
}

async function createC2bCallbackFixture() {
  const suffix = randomUUID();
  const booking = await prisma.booking.create({
    data: {
      reference: `ITEST-C2B-${suffix}`,
      passengerId: passenger.id!,
      tripId: world.tripId!,
      seats: 1,
      idempotencyKey: `itest-c2b-booking-${suffix}`,
      fromStageId: world.stageAId!,
      toStageId: world.stageBId!,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "HELD",
      holdExpiresAt: new Date(Date.now() + 10 * 60_000)
    }
  });
  const transactionId = `ITEST${suffix.replace(/\D/g, "").slice(0, 12).padEnd(12, "0")}`;
  const providerEventId = `c2b:${transactionId}`;
  integrationPaymentEventIds.push(providerEventId);
  return { booking, transactionId, providerEventId };
}

async function createRatingFixture(status: "COMPLETED" | "SCHEDULED" = "COMPLETED") {
  const suffix = randomUUID();
  const now = Date.now();
  const trip = await prisma.trip.create({
    data: {
      saccoId: world.saccoId!, routeId: world.routeId!, vehicleId: world.vehicleId!, driverId: world.driverId!,
      status, scheduledAt: new Date(now - 7_200_000),
      startedAt: status === "COMPLETED" ? new Date(now - 7_000_000) : null,
      completedAt: status === "COMPLETED" ? new Date(now - 3_600_000) : null
    }
  });
  const booking = await prisma.booking.create({
    data: {
      reference: `ITEST-RATE-${suffix}`, passengerId: passenger.id!, tripId: trip.id, seats: 1,
      idempotencyKey: `itest-rate-booking-${suffix}`, fromStageId: world.stageAId!, toStageId: world.stageBId!,
      fareAmountMinor: 15000, currency: "KES", status: "CONFIRMED", confirmedAt: new Date(now - 7_100_000)
    }
  });
  return { trip, booking };
}

/**
 * Binds a throwaway, encrypted M-Pesa account to the fixture SACCO so tenant-scoped callbacks can
 * be exercised. Removed in `finally`, so the shared fixture is left exactly as it was found.
 */
async function withTenantMpesa<T>(saccoId: string, run: (scope: CallbackScope & { shortCode: string }) => Promise<T>): Promise<T> {
  const { createHash } = await import("node:crypto");
  const { encryptField } = await import("../security/fieldCrypto.js");
  const token = `itest-token-${randomUUID()}`;
  const shortCode = `1${randomUUID().replace(/\D/g, "").padEnd(6, "0").slice(0, 6)}`;
  await prisma.saccoMpesaAccount.create({
    data: {
      saccoId,
      environment: "sandbox",
      shortCode,
      shortCodeType: "PAYBILL",
      consumerKeyEnc: encryptField(`itest-key-${saccoId}`, "mpesa:consumerKey"),
      consumerSecretEnc: encryptField(`itest-secret-${saccoId}`, "mpesa:consumerSecret"),
      passkeyEnc: encryptField(`itest-passkey-${saccoId}`, "mpesa:passkey"),
      callbackTokenEnc: encryptField(token, "mpesa:callbackToken"),
      callbackTokenHash: createHash("sha256").update(token).digest("hex"),
      state: "ACTIVE"
    }
  });
  try {
    return await run({ saccoId, token, shortCode });
  } finally {
    await prisma.saccoMpesaAccount.deleteMany({ where: { saccoId } });
  }
}

function c2bConfirmationPayload(input: {
  transactionId: string;
  billReference: string;
  shortCode: string;
  amountKes?: number;
}) {
  return {
    TransactionType: "Pay Bill",
    TransID: input.transactionId,
    TransTime: "20261102100000",
    TransAmount: input.amountKes ?? 150,
    BusinessShortCode: input.shortCode,
    BillRefNumber: input.billReference,
    MSISDN: passenger.phone!,
    FirstName: "ITest"
  };
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const suffix = randomUUID().slice(0, 8);

  const sacco = await prisma.sacco.create({
    data: { id: `itest-sacco-${suffix}`, name: "ITest SACCO", registration: `ITEST-${suffix}`, active: true, plan: "PREMIUM" }
  });
  integrationSaccoId = sacco.id;
  const adminUser = await prisma.user.create({
    data: { id: `itest-admin-${suffix}`, phone: `+254711111${suffix.slice(0, 4)}`, displayName: "ITest Admin", role: "SACCO_ADMIN", passwordHash }
  });
  integrationUserIds.push(adminUser.id);
  const otherAdminUser = await prisma.user.create({
    data: { id: `itest-other-${suffix}`, phone: `+254722222${suffix.slice(0, 4)}`, displayName: "ITest Other Admin", role: "SACCO_ADMIN", passwordHash }
  });
  integrationUserIds.push(otherAdminUser.id);
  // otherAdmin is a real administrator of a *different* SACCO, so login succeeds and the
  // tenant-isolation checks below prove cross-tenant denial rather than tripping the
  // admin-signup gate (which only applies to admins with no membership row at all).
  const otherSacco = await prisma.sacco.create({
    data: { id: `itest-sacco-other-${suffix}`, name: "ITest Other SACCO", registration: `ITEST-OTHER-${suffix}`, active: true, plan: "BASIC" }
  });
  integrationOtherSaccoId = otherSacco.id;
  const passengerUser = await prisma.user.create({
    data: { id: `itest-pass-${suffix}`, phone: `254733333${randomUUID().replace(/\D/g, "").slice(0, 3).padEnd(3, "0")}`, displayName: "ITest Passenger", role: "PASSENGER", passwordHash }
  });
  integrationUserIds.push(passengerUser.id);
  const driverUser = await prisma.user.create({
    data: { id: `itest-drv-${suffix}`, phone: `+254744444${suffix.slice(0, 4)}`, displayName: "ITest Driver", role: "DRIVER", passwordHash }
  });
  integrationUserIds.push(driverUser.id);
  await prisma.membership.create({ data: { userId: adminUser.id, saccoId: sacco.id, status: "ACTIVE" } });
  await prisma.membership.create({ data: { userId: otherAdminUser.id, saccoId: otherSacco.id, status: "ACTIVE" } });
  await prisma.membership.create({ data: { userId: driverUser.id, saccoId: sacco.id, status: "ACTIVE" } });
  const driver = await prisma.driver.create({ data: { userId: driverUser.id, licenseNo: `ITEST-LIC-${suffix}` } });
  const vehicle = await prisma.vehicle.create({
    data: { saccoId: sacco.id, fleetNumber: `IT-${suffix.slice(0, 6)}`, plateNumber: "KIT 001A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", active: true }
  });
  const route = await prisma.route.create({ data: { saccoId: sacco.id, name: "ITest Route", origin: "Alpha", destination: "Beta", active: true } });
  const stageA = await prisma.stage.create({ data: { routeId: route.id, name: "Alpha Stage", sequence: 1 } });
  const stageB = await prisma.stage.create({ data: { routeId: route.id, name: "Beta Stage", sequence: 2 } });
  await prisma.fareRule.create({
    data: {
      routeId: route.id, fromStageId: stageA.id, toStageId: stageB.id,
      amountMinor: 15000, currency: "KES", daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
      startMinute: 0, endMinute: 1439, effectiveFrom: new Date("2020-01-01T00:00:00Z")
    }
  });
  const trip = await prisma.trip.create({
    data: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 3600_000) }
  });

  Object.assign(admin, { id: adminUser.id, phone: adminUser.phone });
  Object.assign(otherAdmin, { id: otherAdminUser.id, phone: otherAdminUser.phone });
  Object.assign(passenger, { id: passengerUser.id, phone: passengerUser.phone });
  Object.assign(world, {
    saccoId: sacco.id, routeId: route.id, stageAId: stageA.id, stageBId: stageB.id,
    vehicleId: vehicle.id, driverId: driver.id, tripId: trip.id, suffix
  });
});

after(async () => {
  if (!dbAvailable) { await prisma.$disconnect(); return; }
  try {
    const saccoId = integrationSaccoId;
    if (saccoId) {
      await prisma.paymentEvent.deleteMany({ where: { providerEventId: { in: integrationPaymentEventIds } } });
      const paymentIds = await prisma.payment.findMany({
        where: { booking: { trip: { saccoId } } },
        select: { id: true }
      });
      const bookingIds = await prisma.booking.findMany({
        where: { trip: { saccoId } },
        select: { id: true }
      });
      await prisma.outboxMessage.deleteMany({
        where: {
          dedupeKey: {
            in: [
              ...paymentIds.map((payment) => `ticket-sms:${payment.id}`),
              ...bookingIds.map((booking) => `walkin-receipt:${booking.id}`)
            ]
          }
        }
      });
      await prisma.payment.deleteMany({ where: { booking: { trip: { saccoId } } } });
      await prisma.booking.deleteMany({ where: { trip: { saccoId } } });
      await prisma.trip.deleteMany({ where: { saccoId } });
      await prisma.fareRule.deleteMany({ where: { route: { saccoId } } });
      await prisma.stage.deleteMany({ where: { route: { saccoId } } });
      await prisma.route.deleteMany({ where: { saccoId } });
      await prisma.vehicleDriver.deleteMany({ where: { vehicle: { saccoId } } });
      await prisma.vehicle.deleteMany({ where: { saccoId } });
      await prisma.payout.deleteMany({ where: { saccoId } });
      await prisma.financialLedgerEntry.deleteMany({ where: { saccoId } });
      await prisma.membership.deleteMany({ where: { saccoId } });
      await prisma.sacco.deleteMany({ where: { id: saccoId } });
    }

    if (integrationOtherSaccoId) {
      await prisma.membership.deleteMany({ where: { saccoId: integrationOtherSaccoId } });
      await prisma.sacco.deleteMany({ where: { id: integrationOtherSaccoId } });
    }

    if (integrationUserIds.length > 0) {
      await prisma.driver.deleteMany({ where: { userId: { in: integrationUserIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: integrationUserIds } } });
      await prisma.auditEvent.deleteMany({ where: { actorId: { in: integrationUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: integrationUserIds } } });
    }
  } finally {
    await prisma.$disconnect();
  }
});

test("health/ready reports database ok", async () => {
  if (!dbAvailable) return;
  const res = await app.get("/api/v1/health/ready");
  assert.equal(res.status, 200);
  assert.equal(res.body.checks.database, "ok");
});

test("login persists a session, issues a working access token, and an audit event", async () => {
  if (!dbAvailable) return;
  admin.token = await login(admin.phone!);

  const sessionCount = await prisma.session.count({ where: { userId: admin.id! } });
  assert.ok(sessionCount >= 1, "expected a persisted session row");
  const auditCount = await prisma.auditEvent.count({ where: { actorId: admin.id!, action: "AUTH_LOGIN" } });
  assert.ok(auditCount >= 1, "expected an AUTH_LOGIN audit event");

  const res = await app.get(`/api/v1/saccos/${world.saccoId}`).set("Authorization", `Bearer ${admin.token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.id, world.saccoId);
});

test("login rejects a wrong password and does not create a session", async () => {
  if (!dbAvailable) return;
  const before_ = await prisma.session.count({ where: { userId: otherAdmin.id! } });
  const res = await app.post("/api/v1/auth/login").send({ phone: otherAdmin.phone!, password: "WrongPassword-123!" });
  assert.equal(res.status, 401);
  const after_ = await prisma.session.count({ where: { userId: otherAdmin.id! } });
  assert.equal(after_, before_);
});

test("tenant isolation: an admin of another SACCO cannot read this SACCO", async () => {
  if (!dbAvailable) return;
  // otherAdmin has no membership in world.saccoId — log in to create their session.
  otherAdmin.token = await login(otherAdmin.phone!);
  const res = await app.get(`/api/v1/saccos/${world.saccoId}`).set("Authorization", `Bearer ${otherAdmin.token}`);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "SACCO_ACCESS_DENIED");
});

test("tenant isolation: fleet listing is denied for a non-member admin", async () => {
  if (!dbAvailable) return;
  const res = await app.get(`/api/v1/saccos/${world.saccoId}/vehicles`).set("Authorization", `Bearer ${otherAdmin.token!}`);
  assert.equal(res.status, 403);
});

test("fleet listing works for the owning SACCO admin", async () => {
  if (!dbAvailable) return;
  const res = await app.get(`/api/v1/saccos/${world.saccoId}/vehicles`).set("Authorization", `Bearer ${admin.token!}`);
  assert.equal(res.status, 200);
  const ids = (res.body.data as Array<{ id: string }>).map((v) => v.id);
  assert.ok(ids.includes(world.vehicleId!), "own vehicle should be listed");
});

test("passengers can track in-transit buses without receiving driver contact details", async () => {
  if (!dbAvailable) return;
  passenger.token = await login(passenger.phone!);
  admin.token = admin.token ?? await login(admin.phone!);
  await prisma.trip.update({ where: { id: world.tripId! }, data: { status: "IN_TRANSIT" } });
  await prisma.tripLocation.create({
    data: {
      tripId: world.tripId!,
      clientEventId: `itest-track-${randomUUID()}`,
      latitude: -1.2864,
      longitude: 36.8172,
      recordedAt: new Date()
    }
  });

  try {
    const tracking = await app.get(`/api/v1/discovery/saccos/${world.saccoId}/tracking/active`).set("Authorization", `Bearer ${passenger.token}`);
    assert.equal(tracking.status, 200);
    assert.equal(tracking.body.data.length, 1);
    assert.equal(tracking.body.data[0].tripId, world.tripId);
    assert.equal(tracking.body.data[0].location.latitude, -1.2864);
    assert.equal("driver" in tracking.body.data[0], false);
    assert.equal(tracking.headers["cache-control"], "no-store");

    const denied = await app.get(`/api/v1/discovery/saccos/${world.saccoId}/tracking/active`).set("Authorization", `Bearer ${admin.token}`);
    assert.equal(denied.status, 403);
  } finally {
    await prisma.trip.update({ where: { id: world.tripId! }, data: { status: "SCHEDULED" } });
  }
});

test("M-Pesa STK callback confirms a held booking and settles the ledger once", async () => {
  if (!dbAvailable) return;
  const fixture = await createStkCallbackFixture();
  const payload = {
    Body: {
      stkCallback: {
        MerchantRequestID: `itest-merchant-${randomUUID()}`,
        CheckoutRequestID: fixture.checkoutRequestId,
        ResultCode: 0,
        ResultDesc: "The service request is processed successfully.",
        CallbackMetadata: {
          Item: [
            { Name: "Amount", Value: 150 },
            { Name: "MpesaReceiptNumber", Value: fixture.receipt }
          ]
        }
      }
    }
  };

  const callback = await postStkCallback(payload);
  assert.equal(callback.status, 200, JSON.stringify(callback.body));
  assert.equal(callback.body.ResultCode, 0);

  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: fixture.payment.id } });
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: fixture.booking.id } });
  assert.equal(payment.status, "VERIFIED");
  assert.equal(payment.providerRef, fixture.receipt);
  assert.ok(payment.verifiedAt);
  assert.equal(booking.status, "CONFIRMED");
  assert.ok(booking.confirmedAt);
  assert.equal(await prisma.paymentEvent.count({ where: { providerEventId: fixture.providerEventId, eventType: "SUCCESS" } }), 1);
  assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: fixture.payment.id } }), 3);

  const replay = await postStkCallback(payload);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(await prisma.paymentEvent.count({ where: { providerEventId: fixture.providerEventId } }), 1);
  assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: fixture.payment.id } }), 3);
});

test("M-Pesa STK callback with the wrong amount stays pending for reconciliation", async () => {
  if (!dbAvailable) return;
  const fixture = await createStkCallbackFixture();
  const callback = await postStkCallback({
    Body: {
      stkCallback: {
        CheckoutRequestID: fixture.checkoutRequestId,
        ResultCode: 0,
        ResultDesc: "The service request is processed successfully.",
        CallbackMetadata: {
          Item: [
            { Name: "Amount", Value: 149 },
            { Name: "MpesaReceiptNumber", Value: fixture.receipt }
          ]
        }
      }
    }
  });

  assert.equal(callback.status, 200, JSON.stringify(callback.body));
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: fixture.payment.id } });
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: fixture.booking.id } });
  const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: fixture.providerEventId } });
  assert.equal(payment.status, "PENDING");
  assert.equal(booking.status, "HELD");
  assert.equal(event.eventType, "RECONCILIATION_REQUIRED");
  assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: fixture.payment.id } }), 0);
});

test("M-Pesa C2B confirmation settles a held booking and replays idempotently", async () => {
  if (!dbAvailable) return;
  const saccoId = world.saccoId;
  assert.ok(saccoId);
  await withTenantMpesa(saccoId, async (scope) => {
    const fixture = await createC2bCallbackFixture();
    const payload = c2bConfirmationPayload({
      transactionId: fixture.transactionId,
      billReference: fixture.booking.reference,
      shortCode: scope.shortCode
    });

    const callback = await postC2bConfirmation(payload, scope);
    assert.equal(callback.status, 200, JSON.stringify(callback.body));
    assert.equal(callback.body.ResultCode, 0);

    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: fixture.booking.id } });
    const payments = await prisma.payment.findMany({ where: { bookingId: fixture.booking.id } });
    const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: fixture.providerEventId } });
    const payment = payments[0];
    assert.equal(booking.status, "CONFIRMED");
    assert.ok(booking.confirmedAt);
    assert.equal(payments.length, 1);
    assert.ok(payment);
    assert.equal(payment.provider, "MPESA_C2B");
    assert.equal(payment.providerRef, fixture.transactionId);
    assert.equal(payment.amountMinor, 15000);
    assert.equal(payment.status, "VERIFIED");
    assert.ok(payment.verifiedAt);
    assert.equal(event.eventType, "SUCCESS");
    assert.equal(event.paymentId, payment.id);
    assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: payment.id } }), 3);

    const replay = await postC2bConfirmation(payload, scope);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(await prisma.payment.count({ where: { bookingId: fixture.booking.id } }), 1);
    assert.equal(await prisma.paymentEvent.count({ where: { providerEventId: fixture.providerEventId } }), 1);
    assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: payment.id } }), 3);
  });
});

test("M-Pesa C2B confirmation retains an unknown booking reference for reconciliation", async () => {
  if (!dbAvailable) return;
  const saccoId = world.saccoId;
  assert.ok(saccoId);
  await withTenantMpesa(saccoId, async (scope) => {
    const transactionId = `ITEST${randomUUID().replace(/\D/g, "").slice(0, 12).padEnd(12, "0")}`;
    const providerEventId = `c2b:${transactionId}`;
    integrationPaymentEventIds.push(providerEventId);
    const callback = await postC2bConfirmation(c2bConfirmationPayload({
      transactionId,
      billReference: `ITEST-UNKNOWN-${randomUUID()}`,
      shortCode: scope.shortCode
    }), scope);

    assert.equal(callback.status, 200, JSON.stringify(callback.body));
    assert.match(callback.body.ResultDesc, /reconciliation required/i);
    const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId } });
    assert.equal(event.provider, "MPESA_C2B");
    assert.equal(event.eventType, "UNMATCHED_REFERENCE");
    assert.equal(event.paymentId, null);
    assert.equal((event.payload as Record<string, unknown>).saccoId, saccoId);

    const replay = await postC2bConfirmation(c2bConfirmationPayload({
      transactionId,
      billReference: `ITEST-UNKNOWN-${randomUUID()}`,
      shortCode: scope.shortCode
    }), scope);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(await prisma.paymentEvent.count({ where: { providerEventId } }), 1);
    assert.equal(await prisma.payment.count({ where: { providerRef: transactionId } }), 0);
  });
});

test("M-Pesa C2B confirmation with an amount mismatch does not settle a booking", async () => {
  if (!dbAvailable) return;
  const saccoId = world.saccoId;
  assert.ok(saccoId);
  await withTenantMpesa(saccoId, async (scope) => {
    const fixture = await createC2bCallbackFixture();
    const ledgerCountBefore = await prisma.financialLedgerEntry.count({ where: { saccoId } });
    const callback = await postC2bConfirmation(c2bConfirmationPayload({
      transactionId: fixture.transactionId,
      billReference: fixture.booking.reference,
      shortCode: scope.shortCode,
      amountKes: 149
    }), scope);

    assert.equal(callback.status, 200, JSON.stringify(callback.body));
    assert.match(callback.body.ResultDesc, /reconciliation required/i);
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: fixture.booking.id } });
    const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: fixture.providerEventId } });
    assert.equal(booking.status, "HELD");
    assert.equal(booking.confirmedAt, null);
    assert.equal(event.eventType, "RECONCILIATION_REQUIRED");
    assert.equal(event.paymentId, null);
    assert.equal(await prisma.payment.count({ where: { bookingId: fixture.booking.id } }), 0);
    assert.equal(await prisma.financialLedgerEntry.count({ where: { saccoId } }), ledgerCountBefore);
  });
});

test("M-Pesa C2B validation accepts only an existing booking with an active hold", async () => {
  if (!dbAvailable) return;
  const saccoId = world.saccoId;
  assert.ok(saccoId);
  await withTenantMpesa(saccoId, async (scope) => {
    const fixture = await createC2bCallbackFixture();

    const accepted = await postC2bValidation({ BillRefNumber: fixture.booking.reference }, scope);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.ResultCode, 0);

    const unknown = await postC2bValidation({ BillRefNumber: `ITEST-UNKNOWN-${randomUUID()}` }, scope);
    assert.equal(unknown.status, 200, JSON.stringify(unknown.body));
    assert.equal(unknown.body.ResultCode, "C2B00012");

    const wrongShortCode = await postC2bValidation({ BillRefNumber: fixture.booking.reference, BusinessShortCode: "999999" }, scope);
    assert.equal(wrongShortCode.status, 200, JSON.stringify(wrongShortCode.body));
    assert.equal(wrongShortCode.body.ResultCode, "C2B00012");

    await prisma.booking.update({
      where: { id: fixture.booking.id },
      data: { holdExpiresAt: new Date(Date.now() - 1_000) }
    });
    const expired = await postC2bValidation({ BillRefNumber: fixture.booking.reference }, scope);
    assert.equal(expired.status, 200, JSON.stringify(expired.body));
    assert.equal(expired.body.ResultCode, "C2B00013");
    assert.equal(await prisma.payment.count({ where: { bookingId: fixture.booking.id } }), 0);
  });
});

test("walk-in cash booking runs for unregistered walk-ups and records cash", async () => {
  if (!dbAvailable) return;
  admin.token = admin.token ?? await login(admin.phone!);
  const endpoint = `/api/v1/saccos/${world.saccoId}/trips/${world.tripId}/bookings/walk-in`;
  const idempotencyKey = `walkin-${randomUUID()}`;

  const missingPhone = await app.post(endpoint).set("Authorization", `Bearer ${admin.token}`).send({
    seats: 1,
    idempotencyKey: `missing-${randomUUID()}`,
    fromStageId: world.stageAId,
    toStageId: world.stageBId
  });
  assert.equal(missingPhone.status, 400);

  const phoneSuffix = randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0");
  const unregisteredPhone = `+254700${phoneSuffix}`;
  const walkUpKey = `unknown-${randomUUID()}`;
  const unregistered = await app.post(endpoint).set("Authorization", `Bearer ${admin.token}`).send({
    seats: 1,
    idempotencyKey: walkUpKey,
    fromStageId: world.stageAId,
    toStageId: world.stageBId,
    passengerPhone: unregisteredPhone,
    passengerName: "Mama Njeri"
  });
  assert.equal(unregistered.status, 201, JSON.stringify(unregistered.body));
  assert.equal(unregistered.body.data.source, "WALK_IN_CASH");
  assert.ok(unregistered.body.boardingPass?.token, "a walk-in sale must hand back a boarding code");
  const walkUp = await prisma.user.findFirst({ where: { phone: { equals: unregisteredPhone } } });
  assert.ok(walkUp, "the conductor's sale must create the passenger identity");
  integrationUserIds.push(walkUp.id);
  assert.equal(walkUp.role, "PASSENGER");
  assert.equal(walkUp.displayName, "Mama Njeri");
  assert.ok(walkUp.passwordHash.length > 20, "walk-up accounts are created with an unusable password");
  const receipt = await prisma.outboxMessage.findFirst({ where: { dedupeKey: `walkin-receipt:${unregistered.body.data.id}` } });
  assert.ok(receipt, "the passenger should receive a receipt SMS");

  const replay = await app.post(endpoint).set("Authorization", `Bearer ${admin.token}`).send({
    seats: 1,
    idempotencyKey: walkUpKey,
    fromStageId: world.stageAId,
    toStageId: world.stageBId,
    passengerPhone: unregisteredPhone
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.id, unregistered.body.data.id);
  assert.equal(replay.body.idempotent, true);
  assert.equal(await prisma.user.count({ where: { phone: { equals: unregisteredPhone } } }), 1, "replaying a sale must not create a second identity");

  const sale = await app.post(endpoint).set("Authorization", `Bearer ${admin.token}`).send({
    seats: 1,
    idempotencyKey,
    fromStageId: world.stageAId,
    toStageId: world.stageBId,
    passengerPhone: passenger.phone!,
    cashCollectedMinor: 15000
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  assert.equal(sale.body.data.passengerId, passenger.id);
  assert.notEqual(sale.body.data.passengerId, admin.id);
  assert.equal(sale.body.data.source, "WALK_IN_CASH");
  assert.equal(sale.body.data.status, "CONFIRMED");
  assert.ok(sale.body.boardingPass?.token);

  const payment = await prisma.payment.findUnique({ where: { idempotencyKey: `CASH-${idempotencyKey}` } });
  assert.ok(payment);
  assert.equal(payment.provider, "CASH");
  assert.equal(payment.status, "VERIFIED");
  assert.equal(payment.amountMinor, 15000);
});

test("unauthenticated requests are rejected", async () => {
  if (!dbAvailable) return;
  const res = await app.get(`/api/v1/saccos/${world.saccoId}`);
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "AUTH_REQUIRED");
});

test("logout revokes the session so the token stops working", async () => {
  if (!dbAvailable) return;
  passenger.token = await login(passenger.phone ?? "");
  // Give the passenger an active membership so the SACCO endpoint itself is reachable.
  await prisma.membership.upsert({
    where: { userId_saccoId: { userId: passenger.id!, saccoId: world.saccoId! } },
    create: { userId: passenger.id!, saccoId: world.saccoId!, status: "ACTIVE" },
    update: { status: "ACTIVE" }
  });
  const auth = { Authorization: `Bearer ${passenger.token}` };

  const ok = await app.get(`/api/v1/saccos/${world.saccoId}`).set(auth);
  assert.equal(ok.status, 200);

  const out = await app.post("/api/v1/auth/logout").set(auth);
  assert.equal(out.status, 204);

  const denied = await app.get(`/api/v1/saccos/${world.saccoId}`).set(auth);
  assert.equal(denied.status, 401);
});

test("refresh rotates the session token and invalidates the old refresh token", async () => {
  if (!dbAvailable) return;
  const loginRes = await app.post("/api/v1/auth/login").send({ phone: passenger.phone!, password });
  assert.equal(loginRes.status, 200);
  const refreshToken = loginRes.body.data.refreshToken as string;
  assert.ok(refreshToken.length >= 32);

  const first = await app.post("/api/v1/auth/refresh").send({ refreshToken });
  assert.equal(first.status, 200);
  const newToken = first.body.data.refreshToken as string;
  assert.notEqual(newToken, refreshToken, "refresh must rotate the token");

  const replay = await app.post("/api/v1/auth/refresh").send({ refreshToken });
  assert.equal(replay.status, 401, "old refresh token must be single-use");
});

test("refresh rejects and revokes a session past its absolute lifetime", async () => {
  if (!dbAvailable) return;
  const { createSessionSecret, hashSessionToken } = await import("../modules/auth/tokens.js");
  const secret = createSessionSecret();
  const session = await prisma.session.create({
    data: {
      userId: passenger.id!,
      tokenHash: hashSessionToken(secret),
      expiresAt: new Date(Date.now() + 60 * 60_000)
    }
  });
  await prisma.session.update({
    where: { id: session.id },
    data: { createdAt: new Date(Date.now() - (env.SESSION_ABSOLUTE_HOURS + 1) * 60 * 60_000) }
  });

  const res = await app.post("/api/v1/auth/refresh").send({ refreshToken: secret });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "SESSION_EXPIRED");
  assert.equal(res.headers["cache-control"], "no-store");
  const revoked = await prisma.session.findUniqueOrThrow({ where: { id: session.id } });
  assert.ok(revoked.revokedAt, "expired absolute session must be revoked");
});

test("fleet radar rejects non-staff roles even with an active membership", async () => {
  if (!dbAvailable) return;
  passenger.token = await login(passenger.phone!);
  await prisma.membership.upsert({
    where: { userId_saccoId: { userId: passenger.id!, saccoId: world.saccoId! } },
    create: { userId: passenger.id!, saccoId: world.saccoId!, status: "ACTIVE" },
    update: { status: "ACTIVE" }
  });

  const res = await app.get(`/api/v1/saccos/${world.saccoId}/tracking/fleet/radar`).set("Authorization", `Bearer ${passenger.token}`);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "FORBIDDEN");
});

test("simulated payouts never move money or write ledger entries", async () => {
  if (!dbAvailable) return;
  admin.token = admin.token ?? await login(admin.phone!);
  const idempotencyKey = `itest-disburse-${randomUUID()}`;

  await withPayoutMode("simulated", async () => {
    const res = await app.post(`/api/v1/saccos/${world.saccoId}/finance/disburse`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ phone: "0700000001", amountMinor: 50000, remarks: "Owner daily earnings", accountType: "VEHICLE_OWNER_PAYOUT", idempotencyKey });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.payout.status, "PAID");
    assert.equal(res.body.data.payout.mode, "SIMULATED");
    assert.equal(res.body.data.payout.provider, "SIMULATED");
    assert.match(res.body.data.message, /no ledger entry/i);

    const payout = await prisma.payout.findUniqueOrThrow({ where: { id: res.body.data.payout.id } });
    assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 0);
    assert.equal(await prisma.auditEvent.count({ where: { action: "PAYOUT_SIMULATED", entityId: payout.id } }), 1);

    const replay = await app.post(`/api/v1/saccos/${world.saccoId}/finance/disburse`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ phone: "0700000001", amountMinor: 50000, remarks: "Owner daily earnings", accountType: "VEHICLE_OWNER_PAYOUT", idempotencyKey });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.data.payout.id, payout.id);
    assert.equal(await prisma.payout.count({ where: { idempotencyKey } }), 1);
  });
});

test("B2C result callback settles a pending payout exactly once", async () => {
  if (!dbAvailable) return;
  const payout = await createPendingPayout();
  const { providerEventId, payload } = b2cResultPayload({ payout, amountKes: 500 });

  const callback = await postB2cResult(payload);
  assert.equal(callback.status, 200, JSON.stringify(callback.body));
  assert.equal(callback.body.ResultCode, 0);

  const settled = await prisma.payout.findUniqueOrThrow({ where: { id: payout.id } });
  assert.equal(settled.status, "PAID");
  assert.ok(settled.providerRef, "provider transaction reference should be stored");
  assert.ok(settled.completedAt);
  assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 1);
  assert.equal(await prisma.paymentEvent.count({ where: { providerEventId, eventType: "PAID" } }), 1);
  assert.equal(await prisma.auditEvent.count({ where: { action: "PAYOUT_PAID", entityId: payout.id } }), 1);

  const replay = await postB2cResult(payload);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 1);
  assert.equal(await prisma.paymentEvent.count({ where: { providerEventId } }), 1);
});

test("B2C amount mismatch keeps the payout unsettled for reconciliation", async () => {
  if (!dbAvailable) return;
  const payout = await createPendingPayout({ amountMinor: 50000 });
  const { payload } = b2cResultPayload({ payout, amountKes: 499 });

  const callback = await postB2cResult(payload);
  assert.equal(callback.status, 200, JSON.stringify(callback.body));

  const result = await prisma.payout.findUniqueOrThrow({ where: { id: payout.id } });
  assert.equal(result.status, "RECONCILIATION_REQUIRED");
  assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 0);
});

test("B2C queue timeout requires reconciliation without posting money", async () => {
  if (!dbAvailable) return;
  const payout = await createPendingPayout();
  const providerEventId = `b2c:${payout.conversationId}`;
  integrationPaymentEventIds.push(providerEventId);

  const callback = await postB2cTimeout({
    Result: {
      ResultCode: 1037,
      ResultDesc: "DS timeout user cannot be reached",
      ConversationID: payout.conversationId,
      OriginatorConversationID: payout.originatorConversationId
    }
  });
  assert.equal(callback.status, 200, JSON.stringify(callback.body));

  const result = await prisma.payout.findUniqueOrThrow({ where: { id: payout.id } });
  assert.equal(result.status, "RECONCILIATION_REQUIRED");
  assert.equal(await prisma.paymentEvent.count({ where: { providerEventId, eventType: "RECONCILIATION_REQUIRED" } }), 1);
  assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 0);
});

test("operator reconciliation settles a payout once and rejects conflicting outcomes", async () => {
  if (!dbAvailable) return;
  admin.token = admin.token ?? await login(admin.phone!);
  const payout = await createPendingPayout({ status: "RECONCILIATION_REQUIRED" });
  const endpoint = `/api/v1/saccos/${world.saccoId}/finance/payouts/${payout.id}/reconcile`;

  const paid = await app.patch(endpoint)
    .set("Authorization", `Bearer ${admin.token}`)
    .send({ resolution: "PAID", note: "Confirmed on the M-Pesa statement" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.data.status, "PAID");
  assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 1);
  assert.equal(await prisma.auditEvent.count({ where: { action: "PAYOUT_RECONCILED", entityId: payout.id } }), 1);

  const idempotent = await app.patch(endpoint)
    .set("Authorization", `Bearer ${admin.token}`)
    .send({ resolution: "PAID", note: "Confirmed on the M-Pesa statement" });
  assert.equal(idempotent.status, 200, JSON.stringify(idempotent.body));
  assert.equal(await prisma.financialLedgerEntry.count({ where: { payoutId: payout.id } }), 1);

  const conflicting = await app.patch(endpoint)
    .set("Authorization", `Bearer ${admin.token}`)
    .send({ resolution: "FAILED", note: "Operator changed their mind" });
  assert.equal(conflicting.status, 409);
  assert.equal(conflicting.body.error.code, "PAYOUT_ALREADY_RESOLVED");
});

test("passenger rates a completed booking once; guards, reads, and aggregates behave", async () => {
  if (!dbAvailable) return;
  passenger.token = passenger.token ?? await login(passenger.phone!);
  admin.token = admin.token ?? await login(admin.phone!);
  const rateUrl = `/api/v1/saccos/${world.saccoId}/ratings`;
  const asPassenger = { Authorization: `Bearer ${passenger.token}` };
  const asAdmin = { Authorization: `Bearer ${admin.token}` };

  const { booking } = await createRatingFixture("COMPLETED");

  // Only a PASSENGER may submit; an admin is rejected by the role guard.
  const wrongRole = await app.post(rateUrl).set(asAdmin).send({ bookingId: booking.id, stars: 5 });
  assert.equal(wrongRole.status, 403);

  // Stars outside 1..5 fail validation.
  const badStars = await app.post(rateUrl).set(asPassenger).send({ bookingId: booking.id, stars: 9 });
  assert.equal(badStars.status, 400);
  assert.equal(badStars.body.error.code, "VALIDATION_ERROR");

  // A confirmed booking on a not-yet-completed trip cannot be rated.
  const pending = await createRatingFixture("SCHEDULED");
  const notCompleted = await app.post(rateUrl).set(asPassenger).send({ bookingId: pending.booking.id, stars: 4 });
  assert.equal(notCompleted.status, 409);
  assert.equal(notCompleted.body.error.code, "TRIP_NOT_COMPLETED");

  // Valid submit returns 201 and attributes the rating to the trip's driver.
  const created = await app.post(rateUrl).set(asPassenger).send({ bookingId: booking.id, stars: 4, comment: "Smooth ride" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.stars, 4);
  assert.equal(created.body.data.driverId, world.driverId);
  assert.equal(created.body.data.routeName, "ITest Route");
  assert.equal(await prisma.auditEvent.count({ where: { action: "DRIVER_RATED", entityId: created.body.data.id } }), 1);

  // A second rating for the same booking is rejected.
  const duplicate = await app.post(rateUrl).set(asPassenger).send({ bookingId: booking.id, stars: 1 });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "RATING_EXISTS");

  // Admin read lists the rating with a real aggregate.
  const adminRead = await app.get(rateUrl).set(asAdmin);
  assert.equal(adminRead.status, 200);
  assert.ok(adminRead.body.data.items.some((i: { bookingId: string }) => i.bookingId === booking.id));
  assert.ok(adminRead.body.data.overall.count >= 1);
  assert.ok(Array.isArray(adminRead.body.data.drivers));

  // The /mine projection is driver-only; a passenger is rejected.
  const mineDenied = await app.get(`${rateUrl}/mine`).set(asPassenger);
  assert.equal(mineDenied.status, 403);
});

test("plan entitlements gate Premium modules: BASIC admin is blocked, core ops stay open, CREATOR bypasses", async () => {
  if (!dbAvailable) return;
  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const suffix = randomUUID().slice(0, 8);
  const basicSaccoId = `itest-basic-${suffix}`;
  const basicAdminId = `itest-basic-admin-${suffix}`;
  const creatorId = `itest-creator-${suffix}`;

  try {
    await prisma.sacco.create({
      data: { id: basicSaccoId, name: "ITest BASIC SACCO", registration: `ITESTB-${suffix}`, active: true, plan: "BASIC" }
    });
    const basicAdmin = await prisma.user.create({
      data: { id: basicAdminId, phone: `+25479${suffix}`, displayName: "ITest Basic Admin", role: "SACCO_ADMIN", passwordHash }
    });
    await prisma.membership.create({ data: { userId: basicAdmin.id, saccoId: basicSaccoId, status: "ACTIVE" } });
    const creator = await prisma.user.create({
      data: { id: creatorId, phone: `+25478${suffix}`, displayName: "ITest Creator", role: "CREATOR", passwordHash }
    });
    const basicToken = await login(basicAdmin.phone);
    const creatorToken = await login(creator.phone);
    const asBasic = { Authorization: `Bearer ${basicToken}` };
    const asCreator = { Authorization: `Bearer ${creatorToken}` };

    // Premium finance module is hard-blocked for a BASIC tenant that IS a member.
    const ledger = await app.get(`/api/v1/saccos/${basicSaccoId}/finance/ledger`).set(asBasic);
    assert.equal(ledger.status, 403, JSON.stringify(ledger.body));
    assert.equal(ledger.body.error.code, "PLAN_UPGRADE_REQUIRED");
    assert.equal(ledger.body.error.details.feature, "finance_ledger_payouts");
    assert.equal(ledger.body.error.details.plan, "BASIC");

    // Premium fleet radar is hard-blocked for BASIC.
    const radar = await app.get(`/api/v1/saccos/${basicSaccoId}/tracking/fleet/radar`).set(asBasic);
    assert.equal(radar.status, 403, JSON.stringify(radar.body));
    assert.equal(radar.body.error.details.feature, "fleet_map_tracking");

    // Core operational reads stay open on BASIC (not gated).
    const trips = await app.get(`/api/v1/saccos/${basicSaccoId}/trips`).set(asBasic);
    assert.equal(trips.status, 200, JSON.stringify(trips.body));

    // A CREATOR bypasses both membership and the plan gate, even on a BASIC SACCO.
    const creatorLedger = await app.get(`/api/v1/saccos/${basicSaccoId}/finance/ledger`).set(asCreator);
    assert.equal(creatorLedger.status, 200, JSON.stringify(creatorLedger.body));
  } finally {
    await prisma.session.deleteMany({ where: { userId: { in: [basicAdminId, creatorId] } } });
    await prisma.membership.deleteMany({ where: { saccoId: basicSaccoId } });
    await prisma.sacco.deleteMany({ where: { id: basicSaccoId } });
    await prisma.user.deleteMany({ where: { id: { in: [basicAdminId, creatorId] } } });
  }
});

test("payments integration status + credential probe are CREATOR-only and fail closed", async () => {
  if (!dbAvailable) return;
  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const suffix = randomUUID().slice(0, 8);
  const creatorId = `itest-pay-creator-${suffix}`;

  try {
    const creator = await prisma.user.create({
      data: { id: creatorId, phone: `+25477${suffix}`, displayName: "ITest Pay Creator", role: "CREATOR", passwordHash }
    });
    const creatorToken = await login(creator.phone);
    admin.token = admin.token ?? await login(admin.phone!);
    const asCreator = { Authorization: `Bearer ${creatorToken}` };
    const asAdmin = { Authorization: `Bearer ${admin.token}` };

    // Authorization: only CREATOR may read the integration posture; admin and anonymous are rejected.
    const anonRead = await app.get("/api/v1/payments/integration");
    assert.equal(anonRead.status, 401, JSON.stringify(anonRead.body));
    const adminRead = await app.get("/api/v1/payments/integration").set(asAdmin);
    assert.equal(adminRead.status, 403, JSON.stringify(adminRead.body));
    const adminProbe = await app.post("/api/v1/payments/integration/probe").set(asAdmin);
    assert.equal(adminProbe.status, 403, JSON.stringify(adminProbe.body));

    // Readiness returns booleans only and must never leak a credential value.
    const read = await app.get("/api/v1/payments/integration").set(asCreator);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const readiness = read.body.data;
    assert.equal(typeof readiness.stk.configured, "boolean");
    assert.equal(typeof readiness.b2c.configured, "boolean");
    assert.ok(["sandbox", "production"].includes(readiness.environment));
    const serialized = JSON.stringify(readiness);
    // No secret material can appear in the posture, whatever the environment holds.
    for (const value of [process.env.MPESA_CONSUMER_SECRET, process.env.MPESA_PASSKEY, process.env.MPESA_SECURITY_CREDENTIAL]) {
      if (value && value.length >= 6) assert.ok(!serialized.includes(value), "readiness must not echo credential values");
    }

    // Fail-closed: with no complete Daraja credentials, the STK path is reported unconfigured.
    const stkComplete = Boolean(
      process.env.MPESA_CONSUMER_KEY
      && process.env.MPESA_CONSUMER_SECRET
      && process.env.MPESA_SHORT_CODE
      && process.env.MPESA_PASSKEY
      && process.env.MPESA_CALLBACK_URL
    );
    assert.equal(readiness.stk.configured, stkComplete);

    // Probe is a no-money OAuth check; with no consumer key/secret it reports not-configured without a call.
    const probe = await app.post("/api/v1/payments/integration/probe").set(asCreator);
    assert.equal(probe.status, 200, JSON.stringify(probe.body));
    assert.ok(typeof probe.body.data.ok === "boolean");
    assert.ok(typeof probe.body.data.message === "string" && probe.body.data.message.length > 0);
    if (!process.env.MPESA_CONSUMER_KEY || !process.env.MPESA_CONSUMER_SECRET) {
      assert.equal(probe.body.data.configured, false);
      assert.equal(probe.body.data.ok, false);
    }

    assert.equal(await prisma.auditEvent.count({ where: { action: "MPESA_CREDENTIAL_PROBE", entityId: "mpesa-daraja" } }) >= 1, true);
  } finally {
    await prisma.session.deleteMany({ where: { userId: { in: [creatorId] } } });
    await prisma.auditEvent.deleteMany({ where: { actorId: creatorId } });
    await prisma.user.deleteMany({ where: { id: creatorId } });
  }
});

test("refresh-token rotation detects replay of a superseded token and revokes the session", async () => {
  if (!dbAvailable) return;
  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const suffix = randomUUID().slice(0, 8);
  const userId = `itest-reuse-${suffix}`;

  try {
    const user = await prisma.user.create({
      data: { id: userId, phone: `+25476${suffix}`, displayName: "ITest Reuse User", role: "DRIVER", passwordHash }
    });

    const loginRes = await app.post("/api/v1/auth/login").send({ phone: user.phone, password });
    assert.equal(loginRes.status, 200, JSON.stringify(loginRes.body));
    const firstRefreshToken = loginRes.body.data.refreshToken as string;
    assert.ok(typeof firstRefreshToken === "string" && firstRefreshToken.length >= 32);

    // Consecutive legitimate rotations always succeed.
    const refresh1 = await app.post("/api/v1/auth/refresh").send({ refreshToken: firstRefreshToken });
    assert.equal(refresh1.status, 200, JSON.stringify(refresh1.body));
    const secondRefreshToken = refresh1.body.data.refreshToken as string;
    assert.notEqual(secondRefreshToken, firstRefreshToken);

    const refresh2 = await app.post("/api/v1/auth/refresh").send({ refreshToken: secondRefreshToken });
    assert.equal(refresh2.status, 200, JSON.stringify(refresh2.body));
    const thirdRefreshToken = refresh2.body.data.refreshToken as string;

    // Replaying the immediately-superseded token is theft: fail closed and revoke.
    const replay = await app.post("/api/v1/auth/refresh").send({ refreshToken: secondRefreshToken });
    assert.equal(replay.status, 401, JSON.stringify(replay.body));
    assert.equal(replay.body.error.code, "SESSION_REUSE_DETECTED");

    // After reuse detection the whole session is revoked, so even the newest token is dead.
    const afterRevoke = await app.post("/api/v1/auth/refresh").send({ refreshToken: thirdRefreshToken });
    assert.equal(afterRevoke.status, 401, JSON.stringify(afterRevoke.body));

    const audit = await prisma.auditEvent.findFirst({ where: { actorId: userId, action: "TOKEN_REUSE_DETECTED" } });
    assert.ok(audit, "reuse must be audited");
  } finally {
    await prisma.auditEvent.deleteMany({ where: { actorId: userId } });
    await prisma.session.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  }
});

test("concurrent refresh requests rotate once and revoke the session on replay", async () => {
  if (!dbAvailable) return;
  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const suffix = randomUUID().slice(0, 8);
  const userId = `itest-refresh-race-${suffix}`;

  try {
    const user = await prisma.user.create({
      data: { id: userId, phone: `+25476${suffix}`, displayName: "ITest Refresh Race", role: "DRIVER", passwordHash }
    });
    const loginRes = await app.post("/api/v1/auth/login").send({ phone: user.phone, password });
    assert.equal(loginRes.status, 200, JSON.stringify(loginRes.body));
    const initialRefreshToken = loginRes.body.data.refreshToken as string;

    const results = await Promise.all([
      app.post("/api/v1/auth/refresh").send({ refreshToken: initialRefreshToken }),
      app.post("/api/v1/auth/refresh").send({ refreshToken: initialRefreshToken })
    ]);

    const successful = results.filter((result) => result.status === 200);
    const rejected = results.filter((result) => result.status === 401);
    assert.equal(successful.length, 1, "only one request may rotate a refresh token");
    assert.equal(rejected.length, 1, "the concurrent replay must be rejected");
    assert.equal(rejected[0]?.body.error.code, "SESSION_REUSE_DETECTED");

    const session = await prisma.session.findFirstOrThrow({ where: { userId } });
    assert.ok(session.revokedAt, "concurrent reuse must revoke the entire session");
    assert.equal(await prisma.auditEvent.count({ where: { actorId: userId, action: "TOKEN_REUSE_DETECTED" } }), 1);
  } finally {
    await prisma.auditEvent.deleteMany({ where: { actorId: userId } });
    await prisma.session.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  }
});

test("anomaly detectors emit durable security alerts (login spike + payout burst)", async () => {
  if (!dbAvailable) return;
  const { observeLoginFailure, observePayoutBurst } = await import("../security/anomaly.js");
  const suffix = randomUUID().slice(0, 8);
  const ipKey = `itest-anomaly-ip-${suffix}`;
  const saccoKey = `itest-anomaly-sacco-${suffix}`;

  try {
    // Login spike (threshold 6): below threshold writes nothing, the crossing writes one alert.
    for (let i = 0; i < 5; i += 1) await observeLoginFailure(ipKey);
    assert.equal(await prisma.auditEvent.count({ where: { action: "SECURITY_ALERT_LOGIN_SPIKE", entityId: ipKey } }), 0);
    await observeLoginFailure(ipKey);
    const loginAlert = await prisma.auditEvent.findFirst({ where: { action: "SECURITY_ALERT_LOGIN_SPIKE", entityId: ipKey } });
    assert.ok(loginAlert, "crossing the login threshold must alert");
    assert.equal(loginAlert?.entity, "Security");
    // The alert must never carry a phone number or credential, only the aggregate key.
    assert.ok(!JSON.stringify(loginAlert?.metadata ?? {}).includes("+254"), "alert metadata must not include phone numbers");

    // Payout burst (threshold 5).
    for (let i = 0; i < 4; i += 1) await observePayoutBurst(saccoKey);
    assert.equal(await prisma.auditEvent.count({ where: { action: "SECURITY_ALERT_PAYOUT_BURST", entityId: saccoKey } }), 0);
    await observePayoutBurst(saccoKey);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: "SECURITY_ALERT_PAYOUT_BURST", entityId: saccoKey } }));
  } finally {
    await prisma.auditEvent.deleteMany({ where: { entityId: { in: [ipKey, saccoKey] } } });
  }
});

test("user phone is encrypted at rest yet resolves transparently for login", async () => {
  if (!dbAvailable) return;
  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const digits = randomUUID().replace(/\D/g, "").slice(0, 8);
  const userId = `itest-enc-${digits}`;
  const plain = `+2547${digits}`;
  const altLocal = `07${digits}`; // 07XXXXXXXX canonicalises to the same 2547XXXXXXXX

  try {
    const created = await prisma.user.create({
      data: { id: userId, phone: plain, displayName: "ITest Encrypted", role: "PASSENGER", passwordHash }
    });
    assert.equal(created.phone, plain, "the extension must decrypt phone on the create result");

    // Read the raw column via $queryRaw, which bypasses the field-security extension.
    const rawRows = await prisma.$queryRaw<{ phone: string; phoneHash: string | null }[]>`
      SELECT phone, "phoneHash" FROM "User" WHERE id = ${userId}`;
    assert.equal(rawRows.length, 1);
    const stored = rawRows[0]!;
    assert.ok(stored.phone.startsWith("v1:"), "the stored phone column must be an encrypted envelope");
    assert.ok(!stored.phone.includes(digits), "ciphertext must not leak the number");
    assert.ok(stored.phoneHash && stored.phoneHash.length === 64, "the blind index must be populated");

    // Login by either representation resolves to the account through the blind index.
    const intl = await app.post("/api/v1/auth/login").send({ phone: plain, password });
    assert.equal(intl.status, 200, JSON.stringify(intl.body));
    const local = await app.post("/api/v1/auth/login").send({ phone: altLocal, password });
    assert.equal(local.status, 200, "an alternate format must canonicalise to the same blind index");
  } finally {
    await prisma.auditEvent.deleteMany({ where: { actorId: userId } });
    await prisma.session.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  }
});



