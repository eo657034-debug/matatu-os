/**
 * Database-backed staff roster / invite integration tests.
 * Rows use the `itest-staff-` prefix and are removed after the run.
 * Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";

const app = supertest(createApp());
const password = "StaffTest-Passw0rd!";
const prefix = `itest-staff-${randomUUID().slice(0, 8)}`;
const digits = () => randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0");

let dbAvailable = false;
const userIds: string[] = [];
let saccoId = "";
let creatorToken = "";
let adminToken = "";
let dispatcherToken = "";
let dispatcherId = "";
let driverUserId = "";
let vehicleId = "";

const phones = {
  creator: `+254799${digits().slice(0, 6)}`,
  admin: `+254798${digits().slice(0, 6)}`,
  dispatcher: `+254797${digits().slice(0, 6)}`,
  driver: `+254796${digits().slice(0, 6)}`,
  passenger: `+254795${digits().slice(0, 6)}`
};

async function login(phone: string): Promise<string> {
  const res = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  return res.body.data.accessToken as string;
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# Staff integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);

  const creator = await prisma.user.create({
    data: { id: `${prefix}-creator`, phone: phones.creator, displayName: "Staff ITest Creator", role: "CREATOR", passwordHash }
  });
  const passenger = await prisma.user.create({
    data: { id: `${prefix}-passenger`, phone: phones.passenger, displayName: "Staff ITest Passenger", role: "PASSENGER", passwordHash }
  });
  userIds.push(creator.id, passenger.id);
  creatorToken = await login(phones.creator);
});

after(async () => {
  if (!dbAvailable) return;
  try {
    if (saccoId) {
      await prisma.staffInvite.deleteMany({ where: { saccoId } });
      await prisma.vehicleDriver.deleteMany({ where: { vehicle: { saccoId } } });
      await prisma.driver.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.membership.deleteMany({ where: { saccoId } });
      await prisma.vehicle.deleteMany({ where: { saccoId } });
      await prisma.sacco.delete({ where: { id: saccoId } });
    }
    await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  } finally {
    await prisma.$disconnect();
  }
});

test("creator provisions a SACCO and the first admin accepts the invite", async () => {
  if (!dbAvailable) return;

  const created = await app
    .post("/api/v1/saccos")
    .set(auth(creatorToken))
    .send({ name: "Staff ITest SACCO", registration: `${prefix}-reg`, plan: "BASIC", admin: { phone: phones.admin, displayName: "Staff ITest Admin" } });

  assert.equal(created.status, 201, JSON.stringify(created.body));
  saccoId = created.body.data.sacco.id;
  assert.equal(created.body.data.sacco.registration, `${prefix}-REG`.toUpperCase());
  const token = created.body.data.invite.token as string;
  assert.match(token, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);

  const preview = await app.get(`/api/v1/auth/invites/${encodeURIComponent(token)}`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.role, "SACCO_ADMIN");
  assert.equal(preview.body.data.saccoName, "Staff ITest SACCO");
  assert.match(preview.body.data.phoneMasked, /^2547\*\*\*\d{3}$/);

  const accepted = await app.post("/api/v1/auth/invites/accept").send({ token, password });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.equal(accepted.body.data.user.role, "SACCO_ADMIN");
  assert.equal(accepted.body.data.saccoId, saccoId);
  assert.equal(accepted.body.data.user.phone.startsWith("+254"), true);
  userIds.push(accepted.body.data.user.id);
  adminToken = accepted.body.data.accessToken;

  const adminPhone = accepted.body.data.user.phone as string;
  const reLogin = await login(adminPhone);
  assert.ok(reLogin.length > 20, "the new admin can sign in with the invite password");

  const replay = await app.post("/api/v1/auth/invites/accept").send({ token, password });
  assert.equal(replay.status, 404);
  assert.equal(replay.body.error.code, "STAFF_INVITE_INVALID");
});

test("an admin cannot appoint another admin, but can invite a dispatcher", async () => {
  if (!dbAvailable) return;

  const forbidden = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(adminToken))
    .send({ role: "SACCO_ADMIN", phone: phones.dispatcher, displayName: "Nope" });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "STAFF_ROLE_FORBIDDEN");

  const roleConflict = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(adminToken))
    .send({ role: "DISPATCHER", phone: phones.passenger, displayName: "Passenger" });
  assert.equal(roleConflict.status, 409);
  assert.equal(roleConflict.body.error.code, "STAFF_ROLE_CONFLICT");

  const created = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(adminToken))
    .send({ role: "DISPATCHER", phone: phones.dispatcher, displayName: "Staff ITest Dispatcher" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.smsQueued, false);

  const pending = await app.get(`/api/v1/saccos/${saccoId}/staff/invites`).set(auth(adminToken));
  assert.equal(pending.status, 200);
  assert.equal(pending.body.data.total, 1);
  assert.match(pending.body.data.invites[0].phoneMasked, /^2547\*\*\*\d{3}$/);

  const accepted = await app.post("/api/v1/auth/invites/accept").send({ token: created.body.data.token, password });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  dispatcherToken = accepted.body.data.accessToken;
  dispatcherId = accepted.body.data.user.id;
  userIds.push(dispatcherId);

  const roster = await app.get(`/api/v1/saccos/${saccoId}/staff`).set(auth(adminToken));
  assert.equal(roster.status, 200);
  assert.equal(roster.body.data.total, 2);
  const self = roster.body.data.members.find((member: { isSelf: boolean }) => member.isSelf);
  assert.equal(self.membershipStatus, "ACTIVE");

  const dispatcherInvite = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(dispatcherToken))
    .send({ role: "CONDUCTOR", phone: phones.driver, displayName: "Nope" });
  assert.equal(dispatcherInvite.status, 403);
});

test("driver invites require a licence and accept into the roster", async () => {
  if (!dbAvailable) return;

  const missingLicence = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(adminToken))
    .send({ role: "DRIVER", phone: phones.driver, displayName: "Staff ITest Driver" });
  assert.equal(missingLicence.status, 400);
  assert.equal(missingLicence.body.error.code, "STAFF_LICENSE_REQUIRED");

  const created = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(adminToken))
    .send({ role: "DRIVER", phone: phones.driver, displayName: "Staff ITest Driver", licenseNo: `${prefix}-DL` });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const accepted = await app.post("/api/v1/auth/invites/accept").send({ token: created.body.data.token, password });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  driverUserId = accepted.body.data.user.id;
  userIds.push(driverUserId);

  const driver = await prisma.driver.findUnique({ where: { userId: driverUserId }, select: { licenseNo: true } });
  assert.equal(driver?.licenseNo, `${prefix}-DL`.toUpperCase());

  const roster = await app.get(`/api/v1/saccos/${saccoId}/staff`).set(auth(adminToken));
  const driverRow = roster.body.data.members.find((member: { userId: string }) => member.userId === driverUserId);
  assert.equal(driverRow.driver.licenseNo, `${prefix}-DL`.toUpperCase());
});

test("vehicles can be assigned to and unassigned from an active driver", async () => {
  if (!dbAvailable) return;

  const vehicle = await app
    .post(`/api/v1/saccos/${saccoId}/vehicles`)
    .set(auth(adminToken))
    .send({ fleetNumber: "IT-01", plateNumber: "KDA 001A", capacity: 14 });
  assert.equal(vehicle.status, 201, JSON.stringify(vehicle.body));
  vehicleId = vehicle.body.data.id;

  const assigned = await app
    .post(`/api/v1/saccos/${saccoId}/vehicles/${vehicleId}/drivers`)
    .set(auth(adminToken))
    .send({ driverId: "does-not-exist" });
  assert.equal(assigned.status, 404);
  assert.equal(assigned.body.error.code, "DRIVER_NOT_FOUND");

  const driver = await prisma.driver.findUnique({ where: { userId: driverUserId }, select: { id: true } });
  const ok = await app
    .post(`/api/v1/saccos/${saccoId}/vehicles/${vehicleId}/drivers`)
    .set(auth(adminToken))
    .send({ driverId: driver!.id });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));

  const vehicles = await app.get(`/api/v1/saccos/${saccoId}/vehicles`).set(auth(adminToken));
  const listed = vehicles.body.data.find((item: { id: string }) => item.id === vehicleId);
  assert.equal(listed.assignments.length, 1);
  assert.equal(listed.assignments[0].driverId, driver!.id);

  const removed = await app.delete(`/api/v1/saccos/${saccoId}/vehicles/${vehicleId}/drivers/${driver!.id}`).set(auth(adminToken));
  assert.equal(removed.status, 200);
  const again = await app.delete(`/api/v1/saccos/${saccoId}/vehicles/${vehicleId}/drivers/${driver!.id}`).set(auth(adminToken));
  assert.equal(again.status, 404);
});

test("suspending a membership blocks that member and the last admin is protected", async () => {
  if (!dbAvailable) return;

  const me = await app.get("/api/v1/auth/me").set(auth(adminToken));
  const adminId = me.body.data.id as string;

  const selfChange = await app.patch(`/api/v1/saccos/${saccoId}/staff/${adminId}`).set(auth(adminToken)).send({ status: "SUSPENDED" });
  assert.equal(selfChange.status, 400);
  assert.equal(selfChange.body.error.code, "STAFF_SELF_CHANGE");

  const suspended = await app.patch(`/api/v1/saccos/${saccoId}/staff/${dispatcherId}`).set(auth(adminToken)).send({ status: "SUSPENDED" });
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body));

  const blocked = await app.get(`/api/v1/saccos/${saccoId}/staff`).set(auth(dispatcherToken));
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "SACCO_ACCESS_DENIED");

  const lastAdmin = await app.patch(`/api/v1/saccos/${saccoId}/staff/${adminId}`).set(auth(creatorToken)).send({ status: "SUSPENDED" });
  assert.equal(lastAdmin.status, 409);
  assert.equal(lastAdmin.body.error.code, "STAFF_LAST_ADMIN");
});
