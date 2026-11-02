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
import { PrismaClient } from "@prisma/client";
import supertest from "supertest";
import { createApp } from "../app.js";
import { env } from "../config/env.js";

const prisma = new PrismaClient();
const app = supertest(createApp());

let dbAvailable = false;
const password = "IntegrationTest-Passw0rd!";
let integrationSaccoId: string | undefined;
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

function postC2bConfirmation(payload: object) {
  let request = app.post("/api/v1/payments/mpesa/c2b/confirmation");
  if (env.MPESA_CALLBACK_TOKEN) {
    request = request.set("Authorization", `Bearer ${env.MPESA_CALLBACK_TOKEN}`);
  }
  return request.send(payload);
}

function postC2bValidation(payload: object) {
  let request = app.post("/api/v1/payments/mpesa/c2b/validation");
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

async function withC2bShortCode<T>(run: (shortCode: string) => Promise<T>): Promise<T> {
  const configuredShortCode = env.MPESA_SHORT_CODE;
  const shortCode = configuredShortCode ?? "ITEST-SHORT-CODE";
  if (!configuredShortCode) env.MPESA_SHORT_CODE = shortCode;
  try {
    return await run(shortCode);
  } finally {
    env.MPESA_SHORT_CODE = configuredShortCode;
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
    data: { id: `itest-sacco-${suffix}`, name: "ITest SACCO", registration: `ITEST-${suffix}`, active: true }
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
  const passengerUser = await prisma.user.create({
    data: { id: `itest-pass-${suffix}`, phone: `254733333${randomUUID().replace(/\D/g, "").slice(0, 3).padEnd(3, "0")}`, displayName: "ITest Passenger", role: "PASSENGER", passwordHash }
  });
  integrationUserIds.push(passengerUser.id);
  const driverUser = await prisma.user.create({
    data: { id: `itest-drv-${suffix}`, phone: `+254744444${suffix.slice(0, 4)}`, displayName: "ITest Driver", role: "DRIVER", passwordHash }
  });
  integrationUserIds.push(driverUser.id);
  await prisma.membership.create({ data: { userId: adminUser.id, saccoId: sacco.id, status: "ACTIVE" } });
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
  const before_ = await prisma.session.count({ where: { user: { phone: otherAdmin.phone! } } });
  const res = await app.post("/api/v1/auth/login").send({ phone: otherAdmin.phone!, password: "WrongPassword-123!" });
  assert.equal(res.status, 401);
  const after_ = await prisma.session.count({ where: { user: { phone: otherAdmin.phone! } } });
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
  await withC2bShortCode(async (shortCode) => {
    const fixture = await createC2bCallbackFixture();
    const payload = c2bConfirmationPayload({
      transactionId: fixture.transactionId,
      billReference: fixture.booking.reference,
      shortCode
    });

    const callback = await postC2bConfirmation(payload);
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

    const replay = await postC2bConfirmation(payload);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(await prisma.payment.count({ where: { bookingId: fixture.booking.id } }), 1);
    assert.equal(await prisma.paymentEvent.count({ where: { providerEventId: fixture.providerEventId } }), 1);
    assert.equal(await prisma.financialLedgerEntry.count({ where: { paymentId: payment.id } }), 3);
  });
});

test("M-Pesa C2B confirmation retains an unknown booking reference for reconciliation", async () => {
  if (!dbAvailable) return;
  const transactionId = `ITEST${randomUUID().replace(/\D/g, "").slice(0, 12).padEnd(12, "0")}`;
  const providerEventId = `c2b:${transactionId}`;
  integrationPaymentEventIds.push(providerEventId);
  const callback = await postC2bConfirmation(c2bConfirmationPayload({
    transactionId,
    billReference: `ITEST-UNKNOWN-${randomUUID()}`,
    shortCode: env.MPESA_SHORT_CODE ?? "ITEST-SHORT-CODE"
  }));

  assert.equal(callback.status, 200, JSON.stringify(callback.body));
  assert.match(callback.body.ResultDesc, /reconciliation required/i);
  const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId } });
  assert.equal(event.provider, "MPESA_C2B");
  assert.equal(event.eventType, "UNMATCHED_REFERENCE");
  assert.equal(event.paymentId, null);

  const replay = await postC2bConfirmation(c2bConfirmationPayload({
    transactionId,
    billReference: `ITEST-UNKNOWN-${randomUUID()}`,
    shortCode: env.MPESA_SHORT_CODE ?? "ITEST-SHORT-CODE"
  }));
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(await prisma.paymentEvent.count({ where: { providerEventId } }), 1);
  assert.equal(await prisma.payment.count({ where: { providerRef: transactionId } }), 0);
});

test("M-Pesa C2B confirmation with an amount mismatch does not settle a booking", async () => {
  if (!dbAvailable) return;
  await withC2bShortCode(async (shortCode) => {
    const fixture = await createC2bCallbackFixture();
    const saccoId = world.saccoId;
    assert.ok(saccoId);
    const ledgerCountBefore = await prisma.financialLedgerEntry.count({ where: { saccoId } });
    const callback = await postC2bConfirmation(c2bConfirmationPayload({
      transactionId: fixture.transactionId,
      billReference: fixture.booking.reference,
      shortCode,
      amountKes: 149
    }));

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
  const fixture = await createC2bCallbackFixture();

  const accepted = await postC2bValidation({ BillRefNumber: fixture.booking.reference });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.ResultCode, 0);

  const unknown = await postC2bValidation({ BillRefNumber: `ITEST-UNKNOWN-${randomUUID()}` });
  assert.equal(unknown.status, 200, JSON.stringify(unknown.body));
  assert.equal(unknown.body.ResultCode, "C2B00012");

  await prisma.booking.update({
    where: { id: fixture.booking.id },
    data: { holdExpiresAt: new Date(Date.now() - 1_000) }
  });
  const expired = await postC2bValidation({ BillRefNumber: fixture.booking.reference });
  assert.equal(expired.status, 200, JSON.stringify(expired.body));
  assert.equal(expired.body.ResultCode, "C2B00013");
  assert.equal(await prisma.payment.count({ where: { bookingId: fixture.booking.id } }), 0);
});

test("walk-in cash booking requires an existing passenger identity and records cash", async () => {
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
  const unregistered = await app.post(endpoint).set("Authorization", `Bearer ${admin.token}`).send({
    seats: 1,
    idempotencyKey: `unknown-${randomUUID()}`,
    fromStageId: world.stageAId,
    toStageId: world.stageBId,
    passengerPhone: unregisteredPhone
  });
  assert.equal(unregistered.status, 409);
  assert.equal(unregistered.body.error.code, "WALK_IN_PASSENGER_NOT_REGISTERED");
  assert.equal(await prisma.user.count({ where: { phone: unregisteredPhone } }), 0);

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
