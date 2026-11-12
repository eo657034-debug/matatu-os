/**
 * Database-backed tests for per-SACCO M-Pesa: the encrypted credential vault, masked admin
 * summaries, callback-token isolation between tenants, tenant-scoped C2B settlement, and the
 * daily settlement statement.
 *
 * Every row uses the `itest-tenant-` prefix and is removed after the run. Skipped automatically
 * when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { nairobiDateKey } from "../modules/operations/analytics.js";
import { buildSaccoReconciliation, eatDayStart } from "../modules/payments/reconciliation.js";
import { resolveSaccoMpesa } from "../modules/payments/tenantMpesa.js";

const prefix = `itest-tenant-${randomUUID().slice(0, 8)}`;
const app = supertest(createApp());
const password = "TenantTest-Passw0rd!";

let dbAvailable = false;
const saccoIds: string[] = [];
const userIds: string[] = [];
const eventIds: string[] = [];
let saccoA = "";
let saccoB = "";
let adminAToken = "";
let adminBToken = "";
let bookingAId = "";
let bookingAReference = "";

function numericShortCode(): string {
  return `6${randomUUID().replace(/\D/g, "").padEnd(6, "0").slice(0, 6)}`;
}

function credentialsFor(shortCode: string) {
  return {
    environment: "sandbox" as const,
    shortCode,
    shortCodeType: "PAYBILL" as const,
    consumerKey: `itest-consumer-key-${shortCode}`,
    consumerSecret: `itest-consumer-secret-${shortCode}`,
    passkey: `itest-passkey-${shortCode}`,
    initiatorName: "itestapi",
    securityCredential: `itest-security-credential-${shortCode}`
  };
}

async function loginAdmin(phone: string): Promise<string> {
  const res = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  return res.body.data.accessToken as string;
}

async function createAccount(saccoId: string, token: string, shortCode: string) {
  const res = await app
    .put(`/api/v1/saccos/${saccoId}/payments/mpesa`)
    .set("Authorization", `Bearer ${token}`)
    .send(credentialsFor(shortCode));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return {
    callbackToken: res.body.data.callbackToken as string,
    summary: res.body.data.summary as { shortCode: string; urls: { stkCallback: string; c2bValidation: string } }
  };
}

async function deleteAccount(saccoId: string) {
  await prisma.saccoMpesaAccount.deleteMany({ where: { saccoId } });
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# tenant payments integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const digits = randomUUID().replace(/\D/g, "").padEnd(7, "0").slice(0, 7);

  const saccoARow = await prisma.sacco.create({
    data: { id: `${prefix}-a`, name: "ITest Tenant A", registration: `${prefix}-REGA`, active: true, plan: "PREMIUM" }
  });
  saccoA = saccoARow.id;
  saccoIds.push(saccoA);

  const saccoBRow = await prisma.sacco.create({
    data: { id: `${prefix}-b`, name: "ITest Tenant B", registration: `${prefix}-REGB`, active: true, plan: "PREMIUM" }
  });
  saccoB = saccoBRow.id;
  saccoIds.push(saccoB);

  const adminA = await prisma.user.create({
    data: { phone: `+25471${digits}`, displayName: "ITest Tenant Admin A", role: "SACCO_ADMIN", passwordHash }
  });
  const adminB = await prisma.user.create({
    data: { phone: `+25472${digits}`, displayName: "ITest Tenant Admin B", role: "SACCO_ADMIN", passwordHash }
  });
  const passenger = await prisma.user.create({
    data: { phone: `25473${digits}`, displayName: "ITest Tenant Passenger", role: "PASSENGER", passwordHash }
  });
  const driverUser = await prisma.user.create({
    data: { phone: `25474${digits}`, displayName: "ITest Tenant Driver", role: "DRIVER", passwordHash }
  });
  userIds.push(adminA.id, adminB.id, passenger.id, driverUser.id);

  await prisma.membership.createMany({
    data: [
      { userId: adminA.id, saccoId: saccoA, status: "ACTIVE" },
      { userId: adminB.id, saccoId: saccoB, status: "ACTIVE" }
    ]
  });

  const vehicle = await prisma.vehicle.create({
    data: { saccoId: saccoA, fleetNumber: `${prefix}-FLEET`, plateNumber: "KTT 001A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", active: true }
  });
  const route = await prisma.route.create({
    data: { saccoId: saccoA, name: "ITest Tenant Route", origin: "Gamma", destination: "Delta", active: true }
  });
  const driver = await prisma.driver.create({ data: { userId: driverUser.id, licenseNo: `${prefix}-LIC` } });
  const trip = await prisma.trip.create({
    data: { saccoId: saccoA, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 3_600_000) }
  });
  const booking = await prisma.booking.create({
    data: {
      reference: `${prefix}-BKA-${randomUUID().slice(0, 6)}`,
      passengerId: passenger.id,
      tripId: trip.id,
      seats: 1,
      idempotencyKey: `${prefix}-bka-${randomUUID()}`,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "HELD",
      holdExpiresAt: new Date(Date.now() + 10 * 60_000)
    }
  });
  bookingAId = booking.id;
  bookingAReference = booking.reference;

  adminAToken = await loginAdmin(adminA.phone);
  adminBToken = await loginAdmin(adminB.phone);
});

after(async () => {
  if (!dbAvailable) {
    await prisma.$disconnect();
    return;
  }
  try {
    const scope = { in: saccoIds };
    await prisma.saccoMpesaAccount.deleteMany({ where: { saccoId: scope } });
    await prisma.paymentEvent.deleteMany({
      where: { OR: [{ id: { in: eventIds } }, { payment: { booking: { trip: { saccoId: scope } } } }] }
    });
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
    await prisma.trip.deleteMany({ where: { saccoId: scope } });
    await prisma.route.deleteMany({ where: { saccoId: scope } });
    await prisma.vehicle.deleteMany({ where: { saccoId: scope } });
    await prisma.membership.deleteMany({ where: { saccoId: scope } });
    await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.sacco.deleteMany({ where: { id: scope } });
    await prisma.driver.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.auditEvent.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  } finally {
    await prisma.$disconnect();
  }
});

test("credentials are write-only, masked, and keep their callback token until rotated", async () => {
  if (!dbAvailable) return;
  const shortCode = numericShortCode();
  try {
    const anon = await app.get(`/api/v1/saccos/${saccoA}/payments/mpesa`);
    assert.equal(anon.status, 401, JSON.stringify(anon.body));
    const outsider = await app.get(`/api/v1/saccos/${saccoA}/payments/mpesa`).set("Authorization", `Bearer ${adminBToken}`);
    assert.equal(outsider.status, 403, JSON.stringify(outsider.body));

    const created = await createAccount(saccoA, adminAToken, shortCode);
    assert.ok(created.callbackToken.length >= 20);
    assert.equal(created.summary.shortCode, shortCode);
    const serialized = JSON.stringify(created);
    const credentials = credentialsFor(shortCode);
    for (const secret of [credentials.consumerKey, credentials.consumerSecret, credentials.passkey, credentials.securityCredential]) {
      assert.ok(!serialized.includes(secret), "the save response must never echo a credential");
    }

    const read = await app.get(`/api/v1/saccos/${saccoA}/payments/mpesa`).set("Authorization", `Bearer ${adminAToken}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.data.source, "tenant");
    assert.equal(read.body.data.state, "ACTIVE");
    assert.equal(read.body.data.callbackToken, undefined);
    assert.equal(read.body.data.urls.stkCallback, created.summary.urls.stkCallback);
    assert.ok(!JSON.stringify(read.body.data).includes(encodeURIComponent(credentials.consumerSecret)));

    const updated = await app
      .put(`/api/v1/saccos/${saccoA}/payments/mpesa`)
      .set("Authorization", `Bearer ${adminAToken}`)
      .send({ ...credentialsFor(shortCode), passkey: `itest-rotated-passkey-${shortCode}` });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.data.callbackToken, null);
    assert.equal(updated.body.data.summary.urls.stkCallback, created.summary.urls.stkCallback);

    const rotated = await app.post(`/api/v1/saccos/${saccoA}/payments/mpesa/rotate-token`).set("Authorization", `Bearer ${adminAToken}`);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.notEqual(rotated.body.data.callbackToken, created.callbackToken);
    assert.ok(!rotated.body.data.summary.urls.stkCallback.includes(created.callbackToken));

    const newToken = rotated.body.data.callbackToken as string;
    const disabled = await app.post(`/api/v1/saccos/${saccoA}/payments/mpesa/disable`).set("Authorization", `Bearer ${adminAToken}`);
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    assert.equal(disabled.body.data.state, "DISABLED");
    assert.equal(await resolveSaccoMpesa(saccoA), null);

    const blocked = await app
      .post(`/api/v1/payments/mpesa/c2b/validation?saccoId=${encodeURIComponent(saccoA)}&token=${encodeURIComponent(newToken)}`)
      .send({ BillRefNumber: bookingAReference });
    assert.equal(blocked.status, 401, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, "MPESA_CALLBACK_UNAUTHORIZED");
  } finally {
    await deleteAccount(saccoA);
  }
});

test("a callback token authorises only its own SACCO", async () => {
  if (!dbAvailable) return;
  const shortCodeA = numericShortCode();
  const shortCodeB = numericShortCode();
  try {
    const accountA = await createAccount(saccoA, adminAToken, shortCodeA);
    const accountB = await createAccount(saccoB, adminBToken, shortCodeB);

    const foreignToken = await app
      .post(`/api/v1/payments/mpesa/c2b/validation?saccoId=${encodeURIComponent(saccoA)}&token=${encodeURIComponent(accountB.callbackToken)}`)
      .send({ BillRefNumber: bookingAReference });
    assert.equal(foreignToken.status, 401, JSON.stringify(foreignToken.body));

    const foreignBooking = await app
      .post(`/api/v1/payments/mpesa/c2b/validation?saccoId=${encodeURIComponent(saccoB)}&token=${encodeURIComponent(accountB.callbackToken)}`)
      .send({ BillRefNumber: bookingAReference });
    assert.equal(foreignBooking.status, 200, JSON.stringify(foreignBooking.body));
    assert.equal(foreignBooking.body.ResultCode, "C2B00012");

    const ownBooking = await app
      .post(`/api/v1/payments/mpesa/c2b/validation?saccoId=${encodeURIComponent(saccoA)}&token=${encodeURIComponent(accountA.callbackToken)}`)
      .send({ BillRefNumber: bookingAReference });
    assert.equal(ownBooking.status, 200, JSON.stringify(ownBooking.body));
    assert.equal(ownBooking.body.ResultCode, 0);
  } finally {
    await deleteAccount(saccoA);
    await deleteAccount(saccoB);
  }
});

test("another SACCO's booking cannot be confirmed through this SACCO's account", async () => {
  if (!dbAvailable) return;
  const shortCodeA = numericShortCode();
  const shortCodeB = numericShortCode();
  try {
    const accountA = await createAccount(saccoA, adminAToken, shortCodeA);
    const accountB = await createAccount(saccoB, adminBToken, shortCodeB);
    const transactionId = `ITESTTENANT${randomUUID().replace(/\D/g, "").slice(0, 8).padEnd(8, "0")}`;
    const providerEventId = `c2b:${transactionId}`;
    eventIds.push(providerEventId);

    const callback = await app
      .post(`/api/v1/payments/mpesa/c2b/confirmation?saccoId=${encodeURIComponent(saccoB)}&token=${encodeURIComponent(accountB.callbackToken)}`)
      .send({
        TransID: transactionId,
        TransAmount: 150,
        BusinessShortCode: shortCodeB,
        BillRefNumber: bookingAReference,
        MSISDN: "254700000001"
      });
    assert.equal(callback.status, 200, JSON.stringify(callback.body));
    assert.match(callback.body.ResultDesc, /reconciliation required/i);

    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingAId } });
    assert.equal(booking.status, "HELD");
    assert.equal(await prisma.payment.count({ where: { bookingId: bookingAId } }), 0);
    const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId } });
    assert.equal(event.eventType, "UNMATCHED_REFERENCE");
    assert.equal((event.payload as Record<string, unknown>).saccoId, saccoB);

    const wrongShortCodeTx = `ITESTTENANT${randomUUID().replace(/\D/g, "").slice(0, 8).padEnd(8, "0")}`;
    const wrongShortCodeEvent = `c2b:${wrongShortCodeTx}`;
    eventIds.push(wrongShortCodeEvent);
    const mismatch = await app
      .post(`/api/v1/payments/mpesa/c2b/confirmation?saccoId=${encodeURIComponent(saccoA)}&token=${encodeURIComponent(accountA.callbackToken)}`)
      .send({
        TransID: wrongShortCodeTx,
        TransAmount: 150,
        BusinessShortCode: shortCodeB,
        BillRefNumber: bookingAReference,
        MSISDN: "254700000001"
      });
    assert.equal(mismatch.status, 200, JSON.stringify(mismatch.body));
    assert.match(mismatch.body.ResultDesc, /reconciliation required/i);
    const mismatchEvent = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: wrongShortCodeEvent } });
    assert.equal(mismatchEvent.eventType, "RECONCILIATION_REQUIRED");
    assert.equal((await prisma.booking.findUniqueOrThrow({ where: { id: bookingAId } })).status, "HELD");
  } finally {
    await deleteAccount(saccoA);
    await deleteAccount(saccoB);
  }
});

test("a short code already linked to another SACCO is refused", async () => {
  if (!dbAvailable) return;
  const shortCode = numericShortCode();
  try {
    await createAccount(saccoA, adminAToken, shortCode);
    const conflict = await app
      .put(`/api/v1/saccos/${saccoB}/payments/mpesa`)
      .set("Authorization", `Bearer ${adminBToken}`)
      .send(credentialsFor(shortCode));
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.error.code, "MPESA_SHORTCODE_TAKEN");
    assert.equal(await prisma.saccoMpesaAccount.count({ where: { saccoId: saccoB } }), 0);
  } finally {
    await deleteAccount(saccoA);
  }
});

test("the settlement statement counts collections and surfaces open exceptions", async () => {
  if (!dbAvailable) return;
  const transactionId = `ITESTUNMATCHED${randomUUID().replace(/\D/g, "").slice(0, 8).padEnd(8, "0")}`;
  const providerEventId = `c2b:${transactionId}`;
  eventIds.push(providerEventId);
  const shortCode = numericShortCode();
  try {
    const account = await createAccount(saccoA, adminAToken, shortCode);
    const payment = await prisma.payment.create({
      data: {
        bookingId: bookingAId,
        provider: "MPESA",
        idempotencyKey: `${prefix}-verified-${randomUUID()}`,
        amountMinor: 15000,
        currency: "KES",
        status: "VERIFIED",
        verifiedAt: new Date()
      }
    });
    const unmatched = await app
      .post(`/api/v1/payments/mpesa/c2b/confirmation?saccoId=${encodeURIComponent(saccoA)}&token=${encodeURIComponent(account.callbackToken)}`)
      .send({
        TransID: transactionId,
        TransAmount: 150,
        BusinessShortCode: shortCode,
        BillRefNumber: `ITEST-NO-BOOKING-${randomUUID()}`,
        MSISDN: "254700000001"
      });
    assert.equal(unmatched.status, 200, JSON.stringify(unmatched.body));
    const event = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId } });

    const report = await buildSaccoReconciliation(saccoA, 7);
    assert.equal(report.days.length, 7);
    assert.equal(report.days.at(-1)?.date, nairobiDateKey(new Date()));
    assert.equal(report.totals.verifiedMinor, 15000);
    assert.equal(report.totals.verifiedCount, 1);
    assert.ok(report.reconciliation.openEvents.some((item) => item.id === event.id));

    assert.equal(eatDayStart("2026-11-10").toISOString(), "2026-11-09T21:00:00.000Z");
    await assert.rejects(() => buildSaccoReconciliation(saccoA, 0), /Reconciliation window/);
    await prisma.payment.deleteMany({ where: { id: payment.id } });
  } finally {
    await deleteAccount(saccoA);
  }
});
