/**
 * Database-backed seat, boarding, refund, and transfer integration tests.
 * Rows use the `itest-bp-` prefix and are removed after the run.
 * Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";

const app = supertest(createApp());
const password = "BoardingTest-Passw0rd!";
const prefix = `itest-bp-${randomUUID().slice(0, 8)}`;

let dbAvailable = false;
let saccoId: string | undefined;
let adminToken = "";
let passengerToken = "";
let driverToken = "";
let otherDriverToken = "";
let conductorToken = "";
let passengerPhone = "";
const userIds: string[] = [];
const world: Record<string, string> = {};

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# boarding integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  const sacco = await prisma.sacco.create({ data: { id: `${prefix}-sacco`, name: "Boarding ITest SACCO", registration: `${prefix}-REG`, active: true } });
  saccoId = sacco.id;
  const admin = await prisma.user.create({ data: { phone: `+2547555${randomUUID().replace(/\D/g, "").slice(0, 5).padEnd(5, "0")}`, displayName: "Boarding ITest Admin", role: "SACCO_ADMIN", passwordHash } });
  const passenger = await prisma.user.create({ data: { phone: `+2547666${randomUUID().replace(/\D/g, "").slice(0, 5).padEnd(5, "0")}`, displayName: "Boarding ITest Passenger", role: "PASSENGER", passwordHash } });
  const driverUser = await prisma.user.create({ data: { phone: `+2547777${randomUUID().replace(/\D/g, "").slice(0, 5).padEnd(5, "0")}`, displayName: "Boarding ITest Driver", role: "DRIVER", passwordHash } });
  const conductorUser = await prisma.user.create({ data: { phone: `+2547999${randomUUID().replace(/\D/g, "").slice(0, 5).padEnd(5, "0")}`, displayName: "Boarding ITest Conductor", role: "CONDUCTOR", passwordHash } });
  userIds.push(admin.id, passenger.id, driverUser.id, conductorUser.id);
  passengerPhone = passenger.phone;
  await prisma.membership.create({ data: { userId: admin.id, saccoId: sacco.id, status: "ACTIVE" } });
  await prisma.membership.create({ data: { userId: driverUser.id, saccoId: sacco.id, status: "ACTIVE" } });
  await prisma.membership.create({ data: { userId: conductorUser.id, saccoId: sacco.id, status: "ACTIVE" } });
  const driver = await prisma.driver.create({ data: { userId: driverUser.id, licenseNo: `${prefix}-LIC` } });
  const secondDriverUser = await prisma.user.create({ data: { phone: `+2547888${randomUUID().replace(/\D/g, "").slice(0, 5).padEnd(5, "0")}`, displayName: "Boarding ITest Second Driver", role: "DRIVER", passwordHash } });
  const secondDriver = await prisma.driver.create({ data: { userId: secondDriverUser.id, licenseNo: `${prefix}-LIC2` } });
  userIds.push(secondDriverUser.id);
  await prisma.membership.create({ data: { userId: secondDriverUser.id, saccoId: sacco.id, status: "ACTIVE" } });
  const vehicle = await prisma.vehicle.create({ data: { saccoId: sacco.id, fleetNumber: `${prefix}-V`, plateNumber: "KBP 001A", capacity: 10, vehicleClass: "FOURTEEN_SEATER", active: true } });
  const route = await prisma.route.create({ data: { saccoId: sacco.id, name: "Boarding ITest Route", origin: "Alpha", destination: "Beta", active: true } });
  const stageA = await prisma.stage.create({ data: { routeId: route.id, name: "Alpha Stage", sequence: 1 } });
  const stageB = await prisma.stage.create({ data: { routeId: route.id, name: "Beta Stage", sequence: 2 } });
  await prisma.fareRule.create({
    data: {
      routeId: route.id, fromStageId: stageA.id, toStageId: stageB.id, amountMinor: 15000, currency: "KES",
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startMinute: 0, endMinute: 1439, effectiveFrom: new Date("2020-01-01T00:00:00Z")
    }
  });
  const trip1 = await prisma.trip.create({ data: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 30 * 60_000) } });
  const trip2 = await prisma.trip.create({ data: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 90 * 60_000) } });
  const trip3 = await prisma.trip.create({ data: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 180 * 60_000) } });
  const trip4 = await prisma.trip.create({ data: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: secondDriver.id, status: "SCHEDULED", scheduledAt: new Date(Date.now() + 240 * 60_000) } });
  const trip5 = await prisma.trip.create({ data: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "COMPLETED", scheduledAt: new Date(Date.now() - 60 * 60_000) } });

  const loginResponse = await app.post("/api/v1/auth/login").send({ phone: admin.phone, password });
  assert.equal(loginResponse.status, 200, JSON.stringify(loginResponse.body));
  adminToken = loginResponse.body.data.accessToken;
  const passengerLogin = await app.post("/api/v1/auth/login").send({ phone: passengerPhone, password });
  assert.equal(passengerLogin.status, 200, JSON.stringify(passengerLogin.body));
  passengerToken = passengerLogin.body.data.accessToken;
  const driverLogin = await app.post("/api/v1/auth/login").send({ phone: secondDriverUser.phone, password });
  assert.equal(driverLogin.status, 200, JSON.stringify(driverLogin.body));
  driverToken = driverLogin.body.data.accessToken;
  const otherDriverLogin = await app.post("/api/v1/auth/login").send({ phone: driverUser.phone, password });
  assert.equal(otherDriverLogin.status, 200, JSON.stringify(otherDriverLogin.body));
  otherDriverToken = otherDriverLogin.body.data.accessToken;
  const conductorLogin = await app.post("/api/v1/auth/login").send({ phone: conductorUser.phone, password });
  assert.equal(conductorLogin.status, 200, JSON.stringify(conductorLogin.body));
  conductorToken = conductorLogin.body.data.accessToken;
  Object.assign(world, {
    routeId: route.id, stageAId: stageA.id, stageBId: stageB.id,
    trip1Id: trip1.id, trip2Id: trip2.id, trip3Id: trip3.id, trip4Id: trip4.id, trip5Id: trip5.id
  });
});

after(async () => {
  if (!dbAvailable) { await prisma.$disconnect(); return; }
  try {
    if (saccoId) {
      // Outbox rows carry no foreign key to the booking, so the receipt SMS for
      // each walk-in sale must be deleted by its dedupe key or it outlives the test
      // and blocks the outbox suite's "no foreign messages" guard.
      const [payments, bookings] = await Promise.all([
        prisma.payment.findMany({ where: { booking: { trip: { saccoId } } }, select: { id: true } }),
        prisma.booking.findMany({ where: { trip: { saccoId } }, select: { id: true } })
      ]);
      const dedupeKeys = [
        ...payments.map((payment) => `ticket-sms:${payment.id}`),
        ...bookings.map((booking) => `walkin-receipt:${booking.id}`)
      ];
      if (dedupeKeys.length > 0) await prisma.outboxMessage.deleteMany({ where: { dedupeKey: { in: dedupeKeys } } });
      await prisma.payment.deleteMany({ where: { booking: { trip: { saccoId } } } });
      await prisma.booking.deleteMany({ where: { trip: { saccoId } } });
      await prisma.trip.deleteMany({ where: { saccoId } });
      await prisma.fareRule.deleteMany({ where: { route: { saccoId } } });
      await prisma.stage.deleteMany({ where: { route: { saccoId } } });
      await prisma.route.deleteMany({ where: { saccoId } });
      await prisma.vehicleDriver.deleteMany({ where: { vehicle: { saccoId } } });
      await prisma.vehicle.deleteMany({ where: { saccoId } });
      await prisma.financialLedgerEntry.deleteMany({ where: { saccoId } });
      await prisma.membership.deleteMany({ where: { saccoId } });
      await prisma.sacco.deleteMany({ where: { id: saccoId } });
    }
    if (userIds.length > 0) {
      await prisma.driver.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.auditEvent.deleteMany({ where: { actorId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  } finally {
    await prisma.$disconnect();
  }
});

function authed(request: supertest.Test) {
  return request.set("Authorization", `Bearer ${adminToken}`);
}

async function walkIn(tripId: string, seatNumbers: number[]) {
  return authed(app.post(`/api/v1/saccos/${saccoId}/trips/${tripId}/bookings/walk-in`).send({
    seats: seatNumbers.length,
    idempotencyKey: `${prefix}-${randomUUID()}`,
    fromStageId: world.stageAId,
    toStageId: world.stageBId,
    seatNumbers,
    passengerPhone
  }));
}

test("walk-in booking assigns selected seats and the seat map marks them occupied", async () => {
  if (!dbAvailable) return;
  const created = await walkIn(world.trip1Id!, [3, 4]);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body.data.seatNumbers, [3, 4]);

  const seats = await authed(app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/seats?fromStageId=${world.stageAId}&toStageId=${world.stageBId}`));
  assert.equal(seats.status, 200);
  assert.deepEqual(seats.body.data.occupiedSeatNumbers, [3, 4]);
  assert.equal(seats.body.data.availableSeats, 8);
  assert.equal(seats.body.data.availableSeatNumbers.length, 8);
});

test("the same seat cannot be sold twice on an overlapping segment", async () => {
  if (!dbAvailable) return;
  const conflict = await walkIn(world.trip1Id!, [3]);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "SEAT_UNAVAILABLE");

  const laterStage = await authed(app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/seats?fromStageId=${world.stageBId}&toStageId=${world.stageBId}`));
  assert.equal(laterStage.status, 400);
});

test("a boarding pass is signed, scoped to its trip, verified once, and reflected in the manifest", async () => {
  if (!dbAvailable) return;
  const booking = await walkIn(world.trip1Id!, [7]);
  assert.equal(booking.status, 201, JSON.stringify(booking.body));
  const bookingId = booking.body.data.id as string;

  const pass = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/${bookingId}/pass`));
  assert.equal(pass.status, 200, JSON.stringify(pass.body));
  assert.equal(pass.body.data.status, "ACTIVE");
  const token = pass.body.data.token as string;

  const wrongTrip = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip2Id}/boarding/verify`).send({ token }));
  assert.equal(wrongTrip.status, 409);
  assert.equal(wrongTrip.body.error.code, "BOARDING_PASS_TRIP_MISMATCH");

  const notBoarding = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/boarding/verify`).send({ token }));
  assert.equal(notBoarding.status, 409);
  assert.equal(notBoarding.body.error.code, "TRIP_NOT_BOARDING");

  const boardTrip = await authed(app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/status`).send({ status: "BOARDING" }));
  assert.equal(boardTrip.status, 200, JSON.stringify(boardTrip.body));

  const verified = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/boarding/verify`).send({ token }));
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.data.alreadyBoarded, false);
  assert.deepEqual(verified.body.data.seatNumbers, [7]);

  const replay = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/boarding/verify`).send({ token }));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.alreadyBoarded, true);

  const tampered = token.split(".");
  tampered[1] = "another-booking";
  const invalid = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/boarding/verify`).send({ token: tampered.join(".") }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "BOARDING_PASS_INVALID");

  const manifest = await authed(app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/manifest`));
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.data.summary.totalBoardedSeats, 1);
  const boarded = manifest.body.data.passengers.find((item: { seatNumbers: number[] }) => item.seatNumbers.includes(7));
  assert.ok(boarded);
  assert.deepEqual(boarded.boardedSeatNumbers, [7]);
  assert.equal(boarded.boardingStatus, "BOARDED");
});

test("a confirmed booking can be refunded under policy and settled", async () => {
  if (!dbAvailable) return;
  const booking = await walkIn(world.trip1Id!, [9]);
  assert.equal(booking.status, 201, JSON.stringify(booking.body));
  const bookingId = booking.body.data.id as string;

  const payment = await prisma.payment.findFirstOrThrow({ where: { bookingId } });
  const accruals = await prisma.financialLedgerEntry.findMany({ where: { paymentId: payment.id } });
  assert.equal(accruals.length, 3, "a cash sale must accrue the revenue split");
  assert.equal(accruals.reduce((sum, entry) => sum + entry.amountMinor, 0), 15000);
  assert.equal(accruals.find((entry) => entry.accountType === "VEHICLE_OWNER_PAYOUT")?.amountMinor, 13125);

  const refund = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/${bookingId}/refund`).send({ reason: "Plans changed" }));
  assert.equal(refund.status, 201, JSON.stringify(refund.body));
  assert.equal(refund.body.data.refund.policy, "HALF");
  assert.equal(refund.body.data.refund.amountMinor, 7500);
  const refundId = refund.body.data.refund.id as string;

  const approve = await authed(app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/${bookingId}/refund/${refundId}`).send({ status: "APPROVED" }));
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  const paid = await authed(app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/${bookingId}/refund/${refundId}`).send({ status: "PAID", note: "Cash returned at counter" }));
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.data.status, "PAID");
  assert.ok(paid.body.data.paidAt);

  const refundedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  assert.equal(refundedPayment.status, "REFUNDED");
  const reversals = await prisma.financialLedgerEntry.findMany({ where: { saccoId: saccoId!, reference: { startsWith: "REFUND-REVERSAL-" } } });
  assert.equal(reversals.length, 3, "a paid refund must reverse every split line");
  assert.equal(reversals.every((entry) => entry.paymentId === null && entry.amountMinor < 0), true);
  assert.equal(reversals.reduce((sum, entry) => sum + entry.amountMinor, 0), -7500);
  const netOwnerAccrual = accruals
    .filter((entry) => entry.accountType === "VEHICLE_OWNER_PAYOUT")
    .concat(reversals.filter((entry) => entry.accountType === "VEHICLE_OWNER_PAYOUT"))
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
  assert.equal(netOwnerAccrual, 6563, "the owner keeps only the unrefunded share");

  const replay = await authed(app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/${bookingId}/refund/${refundId}`).send({ status: "PAID" }));
  assert.equal(replay.status, 409, JSON.stringify(replay.body));
  assert.equal(replay.body.error.code, "REFUND_TRANSITION_INVALID");
  assert.equal(await prisma.financialLedgerEntry.count({ where: { saccoId: saccoId!, reference: { startsWith: "REFUND-REVERSAL-" } } }), 3);

  const afterRefund = await authed(app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/seats?fromStageId=${world.stageAId}&toStageId=${world.stageBId}`));
  assert.equal(afterRefund.body.data.availableSeatNumbers.includes(9), true);

  const secondRefund = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/bookings/${bookingId}/refund`).send({}));
  assert.equal(secondRefund.status, 409);
  assert.equal(secondRefund.body.error.code, "BOOKING_NOT_REFUNDABLE");
});

test("a confirmed booking transfers to another trip when the fare matches, keeping its seats when free", async () => {
  if (!dbAvailable) return;
  const booking = await walkIn(world.trip2Id!, [2, 5]);
  assert.equal(booking.status, 201, JSON.stringify(booking.body));
  const bookingId = booking.body.data.id as string;

  const transfer = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip2Id}/bookings/${bookingId}/transfer`).send({ targetTripId: world.trip3Id }));
  assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
  assert.equal(transfer.body.data.tripId, world.trip3Id);
  assert.deepEqual(transfer.body.data.seatNumbers, [2, 5]);
  assert.equal(transfer.body.data.boardingPass?.status, "ACTIVE", "the walk-in boarding pass moves to the new trip");
  assert.ok(transfer.body.data.boardingPass?.token?.startsWith("matatu1."));

  const oldTripSeats = await authed(app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip2Id}/bookings/seats`));
  assert.equal(oldTripSeats.body.data.occupiedSeatNumbers.includes(2), false);
  const newTripSeats = await authed(app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip3Id}/bookings/seats`));
  assert.deepEqual(newTripSeats.body.data.occupiedSeatNumbers, [2, 5]);

  const sameTrip = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip3Id}/bookings/${bookingId}/transfer`).send({ targetTripId: world.trip3Id }));
  assert.equal(sameTrip.status, 409);
  assert.equal(sameTrip.body.error.code, "TRANSFER_SAME_TRIP");
});

function asDriver(token: string, request: supertest.Test) {
  return request.set("Authorization", `Bearer ${token}`);
}

test("a driver only sees the manifest of the trip they are assigned to", async () => {
  if (!dbAvailable) return;
  const own = await asDriver(driverToken, app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/manifest`));
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.data.tripId, world.trip4Id);

  const other = await asDriver(driverToken, app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip1Id}/manifest`));
  assert.equal(other.status, 403);
  assert.equal(other.body.error.code, "TRIP_DRIVER_MISMATCH");
});

test("a driver verifies boarding on their own trip, including stage pickups in transit", async () => {
  if (!dbAvailable) return;
  const firstBooking = await walkIn(world.trip4Id!, [6]);
  assert.equal(firstBooking.status, 201, JSON.stringify(firstBooking.body));
  const secondBooking = await walkIn(world.trip4Id!, [8]);
  assert.equal(secondBooking.status, 201, JSON.stringify(secondBooking.body));

  const firstPass = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/bookings/${firstBooking.body.data.id}/pass`));
  assert.equal(firstPass.status, 200, JSON.stringify(firstPass.body));
  const secondPass = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/bookings/${secondBooking.body.data.id}/pass`));
  assert.equal(secondPass.status, 200, JSON.stringify(secondPass.body));

  const verifyUrl = `/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/boarding/verify`;
  const beforeBoarding = await asDriver(driverToken, app.post(verifyUrl).send({ token: firstPass.body.data.token }));
  assert.equal(beforeBoarding.status, 409);
  assert.equal(beforeBoarding.body.error.code, "TRIP_NOT_BOARDING");

  const startBoarding = await asDriver(driverToken, app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/status`).send({ status: "BOARDING" }));
  assert.equal(startBoarding.status, 200, JSON.stringify(startBoarding.body));
  const boardedAtGate = await asDriver(driverToken, app.post(verifyUrl).send({ token: firstPass.body.data.token }));
  assert.equal(boardedAtGate.status, 200, JSON.stringify(boardedAtGate.body));
  assert.equal(boardedAtGate.body.data.alreadyBoarded, false);

  const startTransit = await asDriver(driverToken, app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/status`).send({ status: "IN_TRANSIT" }));
  assert.equal(startTransit.status, 200, JSON.stringify(startTransit.body));
  const boardedAtStage = await asDriver(driverToken, app.post(verifyUrl).send({ token: secondPass.body.data.token, seatNumbers: [8] }));
  assert.equal(boardedAtStage.status, 200, JSON.stringify(boardedAtStage.body));
  assert.equal(boardedAtStage.body.data.alreadyBoarded, false);
  assert.deepEqual(boardedAtStage.body.data.seatNumbers, [8]);

  const wrongDriver = await asDriver(otherDriverToken, app.post(verifyUrl).send({ token: secondPass.body.data.token }));
  assert.equal(wrongDriver.status, 403);
  assert.equal(wrongDriver.body.error.code, "TRIP_DRIVER_MISMATCH");

  const manifest = await asDriver(driverToken, app.get(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/manifest`));
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.data.summary.totalBoardedSeats, 2);
  assert.equal(manifest.body.data.passengers.every((item: { boardingStatus: string }) => item.boardingStatus === "BOARDED"), true);
});

test("a conductor sees in-progress trips and can verify boarding but cannot change trip status", async () => {
  if (!dbAvailable) return;
  const list = await asDriver(conductorToken, app.get(`/api/v1/saccos/${saccoId}/trips`));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const ids = list.body.data.map((trip: { id: string }) => trip.id);
  assert.equal(ids.includes(world.trip5Id!), false, "completed trips are not shown to conductors");
  assert.equal(ids.includes(world.trip4Id!), true);

  const conductorPass = await authed(app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/bookings/${(await walkIn(world.trip4Id!, [9])).body.data.id}/pass`));
  assert.equal(conductorPass.status, 200, JSON.stringify(conductorPass.body));
  const verified = await asDriver(conductorToken, app.post(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/boarding/verify`).send({ token: conductorPass.body.data.token }));
  assert.equal(verified.status, 200, JSON.stringify(verified.body));

  const statusChange = await asDriver(conductorToken, app.patch(`/api/v1/saccos/${saccoId}/trips/${world.trip4Id}/status`).send({ status: "COMPLETED" }));
  assert.equal(statusChange.status, 403);
});

test("a passenger releases a live seat hold, while a paid booking must go through the refund flow", async () => {
  if (!dbAvailable) return;
  const seatsUrl = `/api/v1/saccos/${saccoId}/trips/${world.trip3Id}/bookings/seats?fromStageId=${world.stageAId}&toStageId=${world.stageBId}`;
  const hold = await app
    .post(`/api/v1/saccos/${saccoId}/trips/${world.trip3Id}/bookings`)
    .set("Authorization", `Bearer ${passengerToken}`)
    .send({ seats: 1, idempotencyKey: randomUUID(), fromStageId: world.stageAId, toStageId: world.stageBId });
  assert.equal(hold.status, 201, JSON.stringify(hold.body));
  assert.equal(hold.body.data.status, "HELD");
  const held = hold.body.data.seatNumbers as number[];
  const reserved = await authed(app.get(seatsUrl));
  assert.equal(held.every((seat) => reserved.body.data.occupiedSeatNumbers.includes(seat)), true);

  const cancelUrl = `/api/v1/saccos/${saccoId}/trips/${world.trip3Id}/bookings/${hold.body.data.id}/cancel`;
  const cancelled = await app.post(cancelUrl).set("Authorization", `Bearer ${passengerToken}`);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.data.status, "CANCELLED");
  const released = await authed(app.get(seatsUrl));
  assert.equal(held.every((seat) => released.body.data.occupiedSeatNumbers.includes(seat)), false);

  const replay = await app.post(cancelUrl).set("Authorization", `Bearer ${passengerToken}`);
  assert.equal(replay.status, 200, "cancelling an already cancelled hold stays idempotent");

  const paid = await walkIn(world.trip3Id!, [10]);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  const refused = await app
    .post(`/api/v1/saccos/${saccoId}/trips/${world.trip3Id}/bookings/${paid.body.data.id}/cancel`)
    .set("Authorization", `Bearer ${passengerToken}`);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "BOOKING_REFUND_REQUIRED");
});
