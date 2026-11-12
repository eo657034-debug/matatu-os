/**
 * Database-backed proof for passenger data rights (Kenya Data Protection Act):
 * subject access export returns only the caller's data and no secrets, and
 * erasure anonymizes the profile, revokes sessions, clears ticket SMS and
 * payment phone numbers while retaining financial records.
 *
 * Every row uses the `itest-privacy-` prefix and is removed after the run.
 * Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { hashPassword } from "../modules/auth/passwords.js";
import { enqueueSms } from "../jobs/outbox.js";

const prefix = `itest-privacy-${randomUUID().slice(0, 8)}`;
const password = "Privacy-Passw0rd!";
const app = supertest(createApp());

let dbAvailable = false;
let saccoId = "";
let tripId = "";
let bookingAId = "";
let bookingBId = "";
let paymentAId = "";
let paymentBId = "";
let holdBookingId = "";
const userIds: string[] = [];
let passengerAId = "";
let passengerBId = "";
let tokenA = "";
let tokenB = "";
let adminToken = "";
let phoneA = "";
let phoneB = "";

async function login(phone: string): Promise<string> {
  const response = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data.accessToken as string;
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# privacy integration tests skipped: database unavailable");
    return;
  }

  const suffix = randomUUID().replace(/\D/g, "").slice(0, 7).padEnd(7, "5");
  const sacco = await prisma.sacco.create({
    data: { id: `${prefix}-sacco`, name: "ITest Privacy SACCO", registration: `${prefix}-REG`, active: true, plan: "PREMIUM" }
  });
  saccoId = sacco.id;

  const passwordHash = await hashPassword(password);
  const passengerA = await prisma.user.create({
    data: { phone: `+2547${suffix}0`, displayName: "ITest Privacy A", role: "PASSENGER", passwordHash }
  });
  const passengerB = await prisma.user.create({
    data: { phone: `+2547${suffix}1`, displayName: "ITest Privacy B", role: "PASSENGER", passwordHash }
  });
  const admin = await prisma.user.create({
    data: { phone: `+2547${suffix}2`, displayName: "ITest Privacy Admin", role: "SACCO_ADMIN", passwordHash }
  });
  const driverUser = await prisma.user.create({
    data: { phone: `+2547${suffix}3`, displayName: "ITest Privacy Driver", role: "DRIVER", passwordHash }
  });
  userIds.push(passengerA.id, passengerB.id, admin.id, driverUser.id);
  passengerAId = passengerA.id;
  passengerBId = passengerB.id;
  phoneA = passengerA.phone;
  phoneB = passengerB.phone;

  await prisma.membership.create({ data: { userId: admin.id, saccoId, status: "ACTIVE" } });
  const driver = await prisma.driver.create({ data: { userId: driverUser.id, licenseNo: `${prefix}-LIC` } });
  const vehicle = await prisma.vehicle.create({
    data: { saccoId, fleetNumber: `${prefix}-FLEET`, plateNumber: "KPV 001A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", active: true }
  });
  const route = await prisma.route.create({
    data: { saccoId, name: "ITest Privacy Route", origin: "Alpha", destination: "Beta", active: true }
  });
  const trip = await prisma.trip.create({
    data: { saccoId, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 3_600_000) }
  });
  tripId = trip.id;

  const bookingA = await prisma.booking.create({
    data: {
      reference: `${prefix}-A`,
      passengerId: passengerA.id,
      tripId,
      seats: 1,
      idempotencyKey: `${prefix}-booking-a`,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "CONFIRMED",
      confirmedAt: new Date()
    }
  });
  const bookingB = await prisma.booking.create({
    data: {
      reference: `${prefix}-B`,
      passengerId: passengerB.id,
      tripId,
      seats: 1,
      idempotencyKey: `${prefix}-booking-b`,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "CONFIRMED",
      confirmedAt: new Date()
    }
  });
  bookingAId = bookingA.id;
  bookingBId = bookingB.id;

  const paymentA = await prisma.payment.create({
    data: {
      bookingId: bookingA.id,
      provider: "MPESA",
      providerRef: `${prefix}-RCPT-A`,
      idempotencyKey: `${prefix}-payment-a`,
      phone: phoneA,
      amountMinor: 15000,
      currency: "KES",
      status: "VERIFIED",
      verifiedAt: new Date()
    }
  });
  const paymentB = await prisma.payment.create({
    data: {
      bookingId: bookingB.id,
      provider: "MPESA",
      providerRef: `${prefix}-RCPT-B`,
      idempotencyKey: `${prefix}-payment-b`,
      phone: phoneB,
      amountMinor: 15000,
      currency: "KES",
      status: "VERIFIED",
      verifiedAt: new Date()
    }
  });
  paymentAId = paymentA.id;
  paymentBId = paymentB.id;

  const rawPayment = await prisma.$queryRaw<Array<{ phone: string | null }>>`SELECT "phone" FROM "Payment" WHERE "id" = ${paymentA.id}`;
  assert.equal(rawPayment[0]?.phone?.startsWith("v1:"), true, "payment phone must be encrypted at rest");
  const decryptedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentA.id }, select: { phone: true } });
  assert.equal(decryptedPayment.phone, phoneA, "payment phone must read back decrypted for staff views");

  await prisma.driverRating.create({
    data: { saccoId, driverId: driver.id, tripId, bookingId: bookingA.id, passengerId: passengerA.id, stars: 4, comment: "Privacy comment to be cleared" }
  });

  const hold = await prisma.booking.create({
    data: {
      reference: `${prefix}-HOLD`,
      passengerId: passengerA.id,
      tripId,
      seats: 1,
      idempotencyKey: `${prefix}-booking-hold`,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "HELD",
      holdExpiresAt: new Date(Date.now() + 10 * 60_000)
    }
  });
  holdBookingId = hold.id;
  const queued = await enqueueSms({ to: phoneA, message: "Privacy ticket test", dedupeKey: `ticket-sms:${paymentA.id}` });
  assert.equal(queued.queued, true, "the ticket SMS fixture must be queued");
  assert.equal(await prisma.outboxMessage.count({ where: { dedupeKey: `ticket-sms:${paymentA.id}` } }), 1);

  tokenA = await login(phoneA);
  tokenB = await login(phoneB);
  adminToken = await login(admin.phone);
});

after(async () => {
  if (!dbAvailable) {
    await prisma.$disconnect();
    return;
  }
  try {
    const paymentIds = [paymentAId, paymentBId].filter(Boolean);
    if (paymentIds.length > 0) {
      await prisma.outboxMessage.deleteMany({ where: { dedupeKey: { in: paymentIds.map((id) => `ticket-sms:${id}`) } } });
    }
    await prisma.driverRating.deleteMany({ where: { saccoId } });
    await prisma.paymentEvent.deleteMany({ where: { payment: { booking: { trip: { saccoId } } } } });
    await prisma.financialLedgerEntry.deleteMany({ where: { saccoId } });
    await prisma.payment.deleteMany({ where: { booking: { trip: { saccoId } } } });
    await prisma.booking.deleteMany({ where: { trip: { saccoId } } });
    await prisma.trip.deleteMany({ where: { saccoId } });
    await prisma.route.deleteMany({ where: { saccoId } });
    await prisma.vehicle.deleteMany({ where: { saccoId } });
    await prisma.membership.deleteMany({ where: { saccoId } });
    await prisma.sacco.deleteMany({ where: { id: saccoId } });
    await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.driver.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.auditEvent.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: userIds } }] } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  } finally {
    await prisma.$disconnect();
  }
});

test("data export requires a passenger session and returns only that passenger's data", async () => {
  if (!dbAvailable) return;

  const anonymous = await app.get("/api/v1/me/data-export");
  assert.equal(anonymous.status, 401);

  const staff = await app.get("/api/v1/me/data-export").set("Authorization", `Bearer ${adminToken}`);
  assert.equal(staff.status, 403, JSON.stringify(staff.body));

  const own = await app.get("/api/v1/me/data-export").set("Authorization", `Bearer ${tokenB}`);
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.headers["cache-control"], "no-store");
  const data = own.body.data;
  assert.equal(data.subject.id, passengerBId);
  assert.equal(data.subject.phone, phoneB);
  assert.equal(data.bookings.length, 1);
  assert.equal(data.bookings[0].reference, `${prefix}-B`);
  assert.ok(!JSON.stringify(data).includes(`${prefix}-A`), "another passenger's booking must not appear");
  assert.ok(!JSON.stringify(data).includes("Privacy comment to be cleared"), "another passenger's rating must not appear");

  const serialized = JSON.stringify(data);
  for (const forbidden of ["passwordHash", "phoneHash", "tokenHash", "prevTokenHash", "recipientEnc", "payloadEnc", "callbackToken"]) {
    assert.ok(!serialized.includes(forbidden), `export must not contain ${forbidden}`);
  }
  assert.ok(!serialized.includes(password), "export must not contain the password");

  const audit = await prisma.auditEvent.findFirst({ where: { action: "PASSENGER_DATA_EXPORTED", actorId: passengerBId } });
  assert.ok(audit, "export must be audited");
  assert.ok(!JSON.stringify(audit.metadata).includes(phoneB), "audit metadata must not contain the phone number");
});

test("erasure rejects a wrong password, a missing confirmation, and a live seat hold", async () => {
  if (!dbAvailable) return;

  const wrongPassword = await app
    .post("/api/v1/me/erasure")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ password: "Wrong-Passw0rd!", confirmation: "DELETE" });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.body.error.code, "ERASURE_PASSWORD_INVALID");

  const wrongConfirmation = await app
    .post("/api/v1/me/erasure")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ password, confirmation: "delete" });
  assert.equal(wrongConfirmation.status, 400);

  const blocked = await app
    .post("/api/v1/me/erasure")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ password, confirmation: "DELETE" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, "ERASURE_BLOCKED_ACTIVE_HOLD");

  await prisma.booking.update({ where: { id: holdBookingId }, data: { holdExpiresAt: new Date(Date.now() - 60_000) } });

  const stillThere = await prisma.user.findUniqueOrThrow({ where: { id: passengerAId } });
  assert.equal(stillThere.displayName, "ITest Privacy A");
});

test("erasure anonymizes the profile, revokes sessions, clears ticket SMS and keeps financial records", async () => {
  if (!dbAvailable) return;

  const response = await app
    .post("/api/v1/me/erasure")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ password, confirmation: "DELETE" });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.retainedBookings, 2);
  assert.equal(response.body.data.retainedPayments, 1);

  const user = await prisma.user.findUniqueOrThrow({ where: { id: passengerAId } });
  assert.equal(user.displayName, "Deleted passenger");
  assert.equal(user.phone, `deleted-${passengerAId}`);
  assert.equal(user.phoneHash, null);

  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentAId } });
  assert.equal(payment.phone, null, "payment phone number must be cleared");
  assert.equal(payment.amountMinor, 15000, "financial amount must be retained");
  assert.equal(payment.status, "VERIFIED");

  const rating = await prisma.driverRating.findFirstOrThrow({ where: { bookingId: bookingAId } });
  assert.equal(rating.comment, null);
  assert.equal(rating.stars, 4);

  assert.equal(await prisma.outboxMessage.count({ where: { dedupeKey: `ticket-sms:${paymentAId}` } }), 0);

  const oldSession = await app.get("/api/v1/auth/me").set("Authorization", `Bearer ${tokenA}`);
  assert.equal(oldSession.status, 401, "the erased session must be revoked");

  const oldLogin = await app.post("/api/v1/auth/login").send({ phone: phoneA, password });
  assert.equal(oldLogin.status, 401, "the erased account must not sign in with its old credentials");

  const audit = await prisma.auditEvent.findFirst({ where: { action: "PASSENGER_ACCOUNT_ERASED", entityId: passengerAId } });
  assert.ok(audit, "erasure must be audited");
  const metadata = JSON.stringify(audit.metadata);
  assert.ok(!metadata.includes(phoneA));
  assert.ok(!metadata.includes("ITest Privacy A"));
  assert.ok(metadata.includes("retainedPayments"));

  assert.ok(await prisma.booking.findFirst({ where: { passengerId: passengerAId, reference: `${prefix}-A` } }), "booking history is retained");

  const remaining = await prisma.user.findUniqueOrThrow({ where: { id: passengerBId } });
  assert.equal(remaining.displayName, "ITest Privacy B", "another passenger must be untouched");
});
