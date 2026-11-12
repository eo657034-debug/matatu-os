/**
 * Database-backed trip assignment tests.
 * Proves that scheduling a trip durably queues an encrypted SMS to the assigned
 * driver. Rows use the `itest-trip-` prefix and are removed by exact ID after
 * the run. Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { decryptField } from "../security/fieldCrypto.js";

const app = supertest(createApp());
const password = "TripTest-Passw0rd!";
const prefix = `itest-trip-${randomUUID().slice(0, 8)}`;
const digits = () => randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0");

let dbAvailable = false;
let adminUserId = "";
let driverUserId = "";
let saccoId = "";
let routeId = "";
let vehicleId = "";
let driverId = "";
let adminToken = "";
const tripIds: string[] = [];
const bookingIds: string[] = [];
const extraUserIds: string[] = [];

const adminPhone = `+254799${digits()}`;
const driverPhone = `+254798${digits()}`;
const plateNumber = "KDA 999T";

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# Trip integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);

  const admin = await prisma.user.create({
    data: { id: `${prefix}-admin`, phone: adminPhone, displayName: "Trip ITest Admin", role: "SACCO_ADMIN", passwordHash }
  });
  const driverUser = await prisma.user.create({
    data: { id: `${prefix}-driver`, phone: driverPhone, displayName: "Trip ITest Driver", role: "DRIVER", passwordHash }
  });
  adminUserId = admin.id;
  driverUserId = driverUser.id;

  const sacco = await prisma.sacco.create({
    data: { name: "Trip ITest SACCO", registration: `${prefix}-REG`, plan: "BASIC" }
  });
  saccoId = sacco.id;
  await prisma.membership.create({ data: { userId: adminUserId, saccoId, status: "ACTIVE" } });

  const route = await prisma.route.create({
    data: { saccoId, name: "ITest Route", origin: "ITest Origin", destination: "ITest Destination" }
  });
  routeId = route.id;

  const vehicle = await prisma.vehicle.create({
    data: { saccoId, fleetNumber: `${prefix}-F1`, plateNumber, capacity: 14 }
  });
  vehicleId = vehicle.id;

  const driver = await prisma.driver.create({ data: { userId: driverUserId, licenseNo: `${prefix}-LIC` } });
  driverId = driver.id;
  await prisma.vehicleDriver.create({ data: { vehicleId, driverId } });

  const login = await app.post("/api/v1/auth/login").send({ phone: adminPhone, password });
  assert.equal(login.status, 200, `login failed: ${JSON.stringify(login.body)}`);
  adminToken = login.body.data.accessToken as string;
});

after(async () => {
  if (!dbAvailable) return;
  try {
    const dedupeKeys = tripIds.flatMap((id) => [`trip-assigned:${id}`, `trip-cancelled-driver:${id}`]);
    if (bookingIds.length > 0) dedupeKeys.push(...bookingIds.map((id) => `trip-cancelled:${id}`));
    if (dedupeKeys.length > 0) await prisma.outboxMessage.deleteMany({ where: { dedupeKey: { in: dedupeKeys } } });
    if (bookingIds.length > 0) await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
    if (tripIds.length > 0) await prisma.trip.deleteMany({ where: { id: { in: tripIds } } });
    if (vehicleId && driverId) {
      await prisma.vehicleDriver.deleteMany({ where: { vehicleId, driverId } });
    }
    if (driverId) await prisma.driver.deleteMany({ where: { id: driverId } });
    if (vehicleId) await prisma.vehicle.deleteMany({ where: { id: vehicleId } });
    if (routeId) await prisma.route.deleteMany({ where: { id: routeId } });
    if (saccoId) {
      await prisma.membership.deleteMany({ where: { saccoId } });
      await prisma.sacco.deleteMany({ where: { id: saccoId } });
    }
    const userIds = [adminUserId, driverUserId, ...extraUserIds].filter(Boolean);
    if (userIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  } finally {
    await prisma.$disconnect();
  }
});

test("scheduling a trip queues one encrypted, deduped assignment SMS for the driver", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  // 03:30 UTC is 06:30 in Nairobi.
  const scheduledAt = "2026-12-01T03:30:00.000Z";
  const created = await app
    .post(`/api/v1/saccos/${saccoId}/trips`)
    .set({ Authorization: `Bearer ${adminToken}` })
    .send({ routeId, vehicleId, driverId, scheduledAt });

  assert.equal(created.status, 201, JSON.stringify(created.body));
  const tripId = created.body.data.id as string;
  tripIds.push(tripId);

  const dedupeKey = `trip-assigned:${tripId}`;
  const row = await prisma.outboxMessage.findUnique({ where: { dedupeKey } });
  assert.ok(row, "the assignment SMS must be queued durably");
  assert.equal(row.kind, "SMS");
  assert.equal(row.status, "PENDING");
  assert.equal(row.attempts, 0);

  const [raw] = await prisma.$queryRaw<Array<{ recipientEnc: string; payloadEnc: string }>>`
    SELECT "recipientEnc", "payloadEnc" FROM "OutboxMessage" WHERE "dedupeKey" = ${dedupeKey}
  `;
  assert.ok(raw);
  assert.ok(raw.recipientEnc.startsWith("v1:"));
  assert.ok(raw.payloadEnc.startsWith("v1:"));
  assert.ok(!raw.recipientEnc.includes("254798"));
  assert.ok(!raw.payloadEnc.includes("ITest Route"));
  assert.ok(!raw.payloadEnc.includes(plateNumber));

  assert.equal(decryptField(raw.recipientEnc, "outbox:recipient"), driverPhone.slice(1));

  const body = decryptField(raw.payloadEnc, "outbox:payload");
  assert.match(body, /^Trip ITest SACCO: new trip ITest Route, ITest Origin to ITest Destination\./);
  assert.ok(body.includes(`Vehicle ${plateNumber}.`));
  assert.ok(body.includes("Departs Tue 01 Dec, 06:30."), body);
  assert.ok(!body.includes(driverPhone));

  const count = await prisma.outboxMessage.count({ where: { dedupeKey } });
  assert.equal(count, 1);
});

test("cancelling a trip releases holds, raises full refunds, and notifies passengers and the driver", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const paidUser = await prisma.user.create({
    data: { id: `${prefix}-paid`, phone: `+254797${digits()}`, displayName: "Trip ITest Paid", role: "PASSENGER", passwordHash }
  });
  const heldUser = await prisma.user.create({
    data: { id: `${prefix}-held`, phone: `+254796${digits()}`, displayName: "Trip ITest Held", role: "PASSENGER", passwordHash }
  });
  const boardedUser = await prisma.user.create({
    data: { id: `${prefix}-boarded`, phone: `+254795${digits()}`, displayName: "Trip ITest Boarded", role: "PASSENGER", passwordHash }
  });
  extraUserIds.push(paidUser.id, heldUser.id, boardedUser.id);

  const trip = await prisma.trip.create({
    data: { saccoId, routeId, vehicleId, driverId, scheduledAt: new Date("2026-12-02T05:00:00.000Z") }
  });
  tripIds.push(trip.id);

  const paid = await prisma.booking.create({
    data: {
      reference: `${prefix}-PAID`,
      passengerId: paidUser.id,
      tripId: trip.id,
      seats: 1,
      idempotencyKey: `${prefix}-key-paid`,
      status: "CONFIRMED",
      confirmedAt: new Date(),
      fareAmountMinor: 50000,
      currency: "KES"
    }
  });
  bookingIds.push(paid.id);
  await prisma.bookingSeat.create({ data: { bookingId: paid.id, tripId: trip.id, seatNumber: 1 } });
  const pass = await prisma.boardingPass.create({ data: { bookingId: paid.id, tripId: trip.id } });

  const held = await prisma.booking.create({
    data: {
      reference: `${prefix}-HELD`,
      passengerId: heldUser.id,
      tripId: trip.id,
      seats: 1,
      idempotencyKey: `${prefix}-key-held`,
      status: "HELD",
      holdExpiresAt: new Date(Date.now() + 10 * 60_000),
      fareAmountMinor: 30000,
      currency: "KES"
    }
  });
  bookingIds.push(held.id);

  const boarded = await prisma.booking.create({
    data: {
      reference: `${prefix}-BOARDED`,
      passengerId: boardedUser.id,
      tripId: trip.id,
      seats: 1,
      idempotencyKey: `${prefix}-key-boarded`,
      status: "CONFIRMED",
      confirmedAt: new Date(),
      fareAmountMinor: 20000,
      currency: "KES"
    }
  });
  bookingIds.push(boarded.id);
  await prisma.bookingSeat.create({
    data: { bookingId: boarded.id, tripId: trip.id, seatNumber: 3, boardedAt: new Date(), boardedByUserId: driverUserId }
  });

  const response = await app
    .patch(`/api/v1/saccos/${saccoId}/trips/${trip.id}/status`)
    .set({ Authorization: `Bearer ${adminToken}` })
    .send({ status: "CANCELLED" });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.status, "CANCELLED");
  assert.deepEqual(response.body.data.cancellation, {
    expiredHolds: 1,
    refundsRequested: 1,
    refundAmountMinor: 50000,
    currency: "KES",
    boardedBookingsNeedingFollowUp: 1,
    passengersNotified: 1
  });

  const [paidAfter, heldAfter, boardedAfter] = await Promise.all([
    prisma.booking.findUnique({ where: { id: paid.id }, select: { status: true, cancelledAt: true } }),
    prisma.booking.findUnique({ where: { id: held.id }, select: { status: true, holdExpiresAt: true } }),
    prisma.booking.findUnique({ where: { id: boarded.id }, select: { status: true } })
  ]);
  assert.equal(paidAfter?.status, "CANCELLED");
  assert.ok(paidAfter?.cancelledAt);
  assert.equal(heldAfter?.status, "EXPIRED");
  assert.equal(boardedAfter?.status, "CONFIRMED");

  const refund = await prisma.refund.findFirst({ where: { bookingId: paid.id } });
  assert.equal(refund?.status, "REQUESTED");
  assert.equal(refund?.policy, "FULL");
  assert.equal(refund?.amountMinor, 50000);
  assert.equal(refund?.currency, "KES");
  assert.equal(refund?.reason, "Trip cancelled by the SACCO");
  assert.equal(await prisma.refund.count({ where: { bookingId: boarded.id } }), 0);

  const passAfter = await prisma.boardingPass.findUnique({ where: { id: pass.id }, select: { status: true, revokedAt: true } });
  assert.equal(passAfter?.status, "REVOKED");
  assert.ok(passAfter?.revokedAt);

  const passengerKey = `trip-cancelled:${paid.id}`;
  const driverKey = `trip-cancelled-driver:${trip.id}`;
  const rows = await prisma.$queryRaw<Array<{ dedupeKey: string; recipientEnc: string; payloadEnc: string }>>`
    SELECT "dedupeKey", "recipientEnc", "payloadEnc" FROM "OutboxMessage" WHERE "dedupeKey" IN (${passengerKey}, ${driverKey})
  `;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.recipientEnc.startsWith("v1:"));
    assert.ok(row.payloadEnc.startsWith("v1:"));
    assert.ok(!row.recipientEnc.includes("254797"));
    assert.ok(!row.payloadEnc.includes("ITest Route"));
  }
  const passengerRow = rows.find((row) => row.dedupeKey === passengerKey);
  assert.ok(passengerRow);
  assert.equal(decryptField(passengerRow.recipientEnc, "outbox:recipient"), paidUser.phone.slice(1));
  const passengerBody = decryptField(passengerRow.payloadEnc, "outbox:payload");
  assert.ok(passengerBody.includes("was cancelled"), passengerBody);
  assert.ok(passengerBody.includes("KES 500 is queued for refund"), passengerBody);
  assert.ok(passengerBody.includes(paid.reference), passengerBody);

  const driverRow = rows.find((row) => row.dedupeKey === driverKey);
  assert.ok(driverRow);
  const driverBody = decryptField(driverRow.payloadEnc, "outbox:payload");
  assert.ok(driverBody.includes("has been cancelled. Do not depart."), driverBody);

  const audit = await prisma.auditEvent.findFirst({
    where: { action: "TRIP_CANCELLED", entityId: trip.id },
    orderBy: { createdAt: "desc" },
    select: { metadata: true }
  });
  const metadata = audit?.metadata as unknown as Record<string, unknown> | undefined;
  assert.equal(metadata?.expiredHolds, 1);
  assert.equal(metadata?.refundsRequested, 1);
  assert.equal(metadata?.refundAmountMinor, 50000);
  assert.equal(metadata?.boardedBookingsNeedingFollowUp, 1);

  const replay = await app
    .patch(`/api/v1/saccos/${saccoId}/trips/${trip.id}/status`)
    .set({ Authorization: `Bearer ${adminToken}` })
    .send({ status: "CANCELLED" });
  assert.equal(replay.status, 409);
  assert.equal(await prisma.refund.count({ where: { bookingId: paid.id } }), 1);
});
