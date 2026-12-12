/**
 * Database-backed staff roster / invite integration tests.
 * Rows use the `itest-staff-` prefix and are removed after the run.
 * Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { env } from "../config/env.js";
import { blindIndexPhone, decryptField } from "../security/fieldCrypto.js";
import { hashInviteToken } from "../modules/organizations/staffInvites.js";

const app = supertest(createApp());
const password = "StaffTest-Passw0rd!";
const prefix = `itest-staff-${randomUUID().slice(0, 8)}`;
const digits = () => randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0");

let dbAvailable = false;
const userIds: string[] = [];
const additionalSaccoIds: string[] = [];
let saccoId = "";
let creatorToken = "";
let adminToken = "";
let additionalAdminId = "";
let dispatcherToken = "";
let dispatcherId = "";
let driverUserId = "";
let vehicleId = "";
let previousSmsConfig: { apiKey: string | undefined; username: string | undefined } | null = null;
let previousNodeEnv: typeof env.NODE_ENV | null = null;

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

function databaseTest(name: string, run: () => Promise<void>) {
  test(name, async (context) => {
    if (!dbAvailable) {
      context.skip("database unavailable");
      return;
    }
    await run();
  });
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
  previousNodeEnv = env.NODE_ENV;
  env.NODE_ENV = "test";
  previousSmsConfig = { apiKey: env.AT_API_KEY, username: env.AT_USERNAME };
  env.AT_API_KEY = "integration-test-key";
  env.AT_USERNAME = "sandbox";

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

beforeEach(async () => {
  if (!dbAvailable) return;
  const testScopes = ["invites", "admin-access-request", "admin-access-status", "password-reset", "admin-access-invitation", "admin-access-activation"]
    .map(scope => `${scope}:${process.pid}`);
  await prisma.rateLimitBucket.deleteMany({ where: { scope: { in: testScopes } } });
});

after(async () => {
  if (!dbAvailable) return;
  try {
    const requestRows = await prisma.adminAccessRequest.findMany({
      where: { saccoRegistration: { startsWith: `${prefix}-`.toUpperCase() } },
      select: { id: true, userId: true, saccoId: true }
    });
    const testUserIds = [...new Set([...userIds, ...requestRows.flatMap(request => request.userId ? [request.userId] : [])])];
    const saccoIds = [...new Set([saccoId, ...additionalSaccoIds, ...requestRows.flatMap(request => request.saccoId ? [request.saccoId] : [])].filter(Boolean))];
    const inviteRows = saccoIds.length
      ? await prisma.staffInvite.findMany({ where: { saccoId: { in: saccoIds } }, select: { id: true } })
      : [];
    const resetTokens = testUserIds.length
      ? await prisma.passwordResetToken.findMany({ where: { userId: { in: testUserIds } }, select: { id: true } })
      : [];
    const dedupeKeys = [
      ...inviteRows.map(invite => `staff-invite:${invite.id}`),
      ...resetTokens.map(token => `password-reset:${token.id}`)
    ];
    if (dedupeKeys.length) await prisma.outboxMessage.deleteMany({ where: { dedupeKey: { in: dedupeKeys } } });
    if (requestRows.length) await prisma.adminAccessRequest.deleteMany({ where: { id: { in: requestRows.map(request => request.id) } } });
    if (saccoIds.length) {
      await prisma.staffInvite.deleteMany({ where: { saccoId: { in: saccoIds } } });
      await prisma.vehicleDriver.deleteMany({ where: { vehicle: { saccoId: { in: saccoIds } } } });
      await prisma.vehicle.deleteMany({ where: { saccoId: { in: saccoIds } } });
      await prisma.driver.deleteMany({ where: { userId: { in: testUserIds } } });
      await prisma.membership.deleteMany({ where: { saccoId: { in: saccoIds } } });
      await prisma.sacco.deleteMany({ where: { id: { in: saccoIds } } });
    }
    if (testUserIds.length) {
      await prisma.session.deleteMany({ where: { userId: { in: testUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
  } finally {
    await prisma.$disconnect();
    if (previousSmsConfig) {
      env.AT_API_KEY = previousSmsConfig.apiKey;
      env.AT_USERNAME = previousSmsConfig.username;
    }
    if (previousNodeEnv) env.NODE_ENV = previousNodeEnv;
  }
});

function activationCode(code: string): string {
  assert.match(code, /^[0-9A-Z]{4}(?:-[0-9A-Z]{4}){7}$/);
  return code;
}

function activationToken(invitationUrl: string): string {
  const url = new URL(invitationUrl);
  const token = new URLSearchParams(url.hash.slice(1)).get("activation") ?? new URLSearchParams(url.hash.slice(1)).get("invite");
  assert.ok(token, "staff invitation URL must carry a token in its fragment");
  return token;
}

async function requestAndApproveAdmin(name: string, phone: string, registration = `${prefix}-REG`.toUpperCase()) {
  const request = await app.post("/api/v1/admin-access/requests").send({
    name,
    phone,
    password,
    saccoName: "Staff ITest SACCO",
    saccoRegistration: registration
  });
  assert.equal(request.status, 201, JSON.stringify(request.body));
  const accessRequest = await prisma.adminAccessRequest.findFirstOrThrow({
    where: { phoneHash: blindIndexPhone(phone), saccoRegistration: registration }
  });
  assert.ok(accessRequest.userId);
  userIds.push(accessRequest.userId);
  const approved = await app.post(`/api/v1/admin-access/requests/${accessRequest.id}/approve`).set(auth(creatorToken)).send({});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const reviewedRequest = await prisma.adminAccessRequest.findUniqueOrThrow({
    where: { id: accessRequest.id },
    select: { saccoId: true }
  });
  if (reviewedRequest.saccoId) additionalSaccoIds.push(reviewedRequest.saccoId);
  const accountToken = await login(phone);
  return { accessRequest, approved, accountToken };
}

async function inviteCode(inviteId: string): Promise<string> {
  const message = await prisma.outboxMessage.findUnique({ where: { dedupeKey: `staff-invite:${inviteId}` } });
  assert.ok(message, "invite SMS should be durably queued");
  const body = decryptField(message.payloadEnc, "outbox:payload");
  const token = body.match(/\b[0-9A-Z]{4}(?:-[0-9A-Z]{4}){3}\b/)?.[0];
  assert.ok(token, "queued invite message should contain its one-time code");
  return token;
}

databaseTest("an Admin registers a SACCO and Creator approval creates its BASIC workspace", async () => {
  if (!dbAvailable) return;

  const directProvision = await app
    .post("/api/v1/saccos")
    .set(auth(creatorToken))
    .send({ name: "Staff ITest SACCO", registration: `${prefix}-reg`, plan: "PREMIUM", admin: { phone: phones.admin, displayName: "Staff ITest Admin" } });
  assert.equal(directProvision.status, 410, JSON.stringify(directProvision.body));
  assert.equal(directProvision.body.error.code, "SACCO_REGISTRATION_REQUIRES_APPROVAL");

  assert.equal(await prisma.sacco.count({ where: { registration: `${prefix}-REG`.toUpperCase() } }), 0);
  const conflictingApplication = await app.post("/api/v1/admin-access/requests").send({
    name: "Passenger Applicant",
    phone: phones.passenger,
    password,
    saccoName: "Staff ITest SACCO",
    saccoRegistration: `${prefix}-REG`
  });
  assert.equal(conflictingApplication.status, 409);
  assert.equal(conflictingApplication.body.error.code, "ADMIN_ACCESS_ACCOUNT_EXISTS");
  assert.equal(await prisma.sacco.count({ where: { registration: `${prefix}-REG`.toUpperCase() } }), 0, "a conflicting account must not leave an orphan SACCO");

  const previousSmsConfig = { apiKey: env.AT_API_KEY, username: env.AT_USERNAME };
  env.AT_API_KEY = undefined;
  env.AT_USERNAME = undefined;
  try {
    const request = await app.post("/api/v1/admin-access/requests").send({
      name: "Staff ITest Admin",
      phone: phones.admin,
      password,
      saccoName: "Staff ITest SACCO",
      saccoRegistration: `${prefix}-REG`
    });
    assert.equal(request.status, 201, JSON.stringify(request.body));
    assert.equal(await prisma.sacco.count({ where: { registration: `${prefix}-REG`.toUpperCase() } }), 0, "an unapproved application must not create operational records");

    const accessRequest = await prisma.adminAccessRequest.findFirstOrThrow({
      where: { phoneHash: blindIndexPhone(phones.admin), saccoRegistration: `${prefix}-REG`.toUpperCase() }
    });
    assert.ok(accessRequest.userId, "registration creates and binds the applicant account");
    userIds.push(accessRequest.userId);
    const applicant = await prisma.user.findUniqueOrThrow({
      where: { id: accessRequest.userId },
      select: { role: true, memberships: { select: { id: true } } }
    });
    assert.equal(applicant.role, "SACCO_ADMIN");
    assert.deepEqual(applicant.memberships, [], "pending applicants have no SACCO membership");
    const pendingLogin = await app.post("/api/v1/auth/login").send({ phone: phones.admin, password });
    assert.equal(pendingLogin.status, 200, JSON.stringify(pendingLogin.body));
    const pendingRefresh = await app.post("/api/v1/auth/refresh").send({ refreshToken: pendingLogin.body.data.refreshToken });
    assert.equal(pendingRefresh.status, 200, JSON.stringify(pendingRefresh.body));
    const applicantToken = pendingRefresh.body.data.accessToken as string;
    adminToken = applicantToken;
    const pendingProtectedSacco = await prisma.sacco.create({
      data: { name: "Pending Isolation ITest SACCO", registration: `${prefix}-PENDING-PROTECTED`.toUpperCase(), active: true }
    });
    additionalSaccoIds.push(pendingProtectedSacco.id);
    assert.equal(
      (await app.get(`/api/v1/saccos/${pendingProtectedSacco.id}`).set(auth(applicantToken))).status,
      403,
      "a pending applicant cannot access protected SACCO operations"
    );
    const passengerToken = await login(phones.passenger);
    assert.equal(
      (await app.post(`/api/v1/admin-access/requests/${accessRequest.id}/approve`).set(auth(passengerToken)).send({})).status,
      403,
      "only a Creator may approve an application"
    );

    const approved = await app
      .post(`/api/v1/admin-access/requests/${accessRequest.id}/approve`)
      .set(auth(creatorToken))
      .send({});
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.data.status, "APPROVED");
    const code = activationCode(approved.body.data.activationCode);

    const sacco = await prisma.sacco.findUniqueOrThrow({ where: { registration: `${prefix}-REG`.toUpperCase() } });
    saccoId = sacco.id;
    assert.equal(sacco.name, "Staff ITest SACCO");
    assert.equal(sacco.plan, "BASIC", "Admin applications must never grant Premium by default");
    assert.equal((await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: accessRequest.id } })).saccoId, saccoId);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: "SACCO_CREATED", entityId: saccoId } }));
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: "ADMIN_ACCESS_REQUEST_APPROVED", entityId: accessRequest.id } }));
    assert.equal((await app.get(`/api/v1/saccos/${saccoId}`).set(auth(applicantToken))).status, 403, "approval alone must not grant dashboard access");
    assert.equal((await app.post(`/api/v1/admin-access/requests/${accessRequest.id}/approve`).set(auth(creatorToken)).send({})).status, 409, "approval must not be repeatable");

    const approvedRequest = await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: accessRequest.id } });
    assert.ok(approvedRequest.activationInviteId);
    const invite = await prisma.staffInvite.findUniqueOrThrow({ where: { id: approvedRequest.activationInviteId! } });
    assert.equal(invite.tokenHash, hashInviteToken(code));
    assert.notEqual(invite.tokenHash, code, "only the activation-code hash is stored");
    assert.equal(await prisma.outboxMessage.count({ where: { dedupeKey: `staff-invite:${invite.id}` } }), 0, "approval must not enqueue provider delivery");

    assert.equal((await app.post("/api/v1/admin-access/activate").send({ activationCode: code })).status, 401);
    assert.equal((await app.post("/api/v1/admin-access/activate").set(auth(passengerToken)).send({ activationCode: code })).status, 403);
    const otherPhone = `+254794${digits()}`;
    const otherApplication = await app.post("/api/v1/admin-access/requests").send({
      name: "Other ITest Applicant",
      phone: otherPhone,
      password,
      saccoName: "Staff ITest SACCO",
      saccoRegistration: `${prefix}-REG`
    });
    assert.equal(otherApplication.status, 201, JSON.stringify(otherApplication.body));
    const otherRequest = await prisma.adminAccessRequest.findFirstOrThrow({ where: { phoneHash: blindIndexPhone(otherPhone) } });
    assert.ok(otherRequest.userId);
    userIds.push(otherRequest.userId);
    const otherToken = await login(otherPhone);
    assert.equal(
      (await app.post("/api/v1/admin-access/activate").set(auth(otherToken)).send({ activationCode: code })).status,
      404,
      "activation code must be bound to the applicant account"
    );
    assert.equal(
      (await app.post("/api/v1/admin-access/activate").set(auth(applicantToken)).send({ activationCode: "AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA" })).status,
      404,
      "a fabricated code must not activate an account"
    );
    const activations = await Promise.all([
      app.post("/api/v1/admin-access/activate").set(auth(applicantToken)).send({ activationCode: code }),
      app.post("/api/v1/admin-access/activate").set(auth(applicantToken)).send({ activationCode: code })
    ]);
    assert.deepEqual(activations.map(result => result.status).sort(), [200, 409], "concurrent activation must consume the code once");
    assert.equal(activations.find(result => result.status === 200)!.body.data.status, "ACTIVATED");

    const activatedRequest = await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: accessRequest.id } });
    assert.equal(activatedRequest.status, "ACTIVATED");
    assert.ok(activatedRequest.activatedAt);
    const acceptedInvite = await prisma.staffInvite.findUniqueOrThrow({ where: { id: invite.id } });
    assert.ok(acceptedInvite.acceptedAt);
    const membership = await prisma.membership.findUniqueOrThrow({
      where: { userId_saccoId: { userId: accessRequest.userId, saccoId } }
    });
    assert.equal(membership.status, "ACTIVE");
    const dashboard = await app.get(`/api/v1/saccos/${saccoId}/vehicles`).set(auth(applicantToken));
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));

    const relogin = await app.post("/api/v1/auth/login").send({ phone: phones.admin, password });
    assert.equal(relogin.status, 200, JSON.stringify(relogin.body));
    assert.equal((await app.get(`/api/v1/saccos/${saccoId}/vehicles`).set(auth(relogin.body.data.accessToken))).status, 200);
    const replay = await app.post("/api/v1/admin-access/activate").set(auth(applicantToken)).send({ activationCode: code });
    assert.equal(replay.status, 409);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: "ADMIN_ACCESS_ACTIVATED", entityId: accessRequest.id } }));
  } finally {
    env.AT_API_KEY = previousSmsConfig.apiKey;
    env.AT_USERNAME = previousSmsConfig.username;
  }
});

databaseTest("Creator approval stays pending until an authenticated Creator completes staff step-up", async () => {
  if (!dbAvailable) return;
  const previousRoles = [...env.MFA_REQUIRED_ROLES];
  const phone = `+254794${digits().slice(0, 6)}`;
  const registration = `${prefix}-MFA-REVIEW`.toUpperCase();
  try {
    env.MFA_REQUIRED_ROLES.splice(0, env.MFA_REQUIRED_ROLES.length, "CREATOR");
    const submitted = await app.post("/api/v1/admin-access/requests").send({
      name: "Step-up Gate Applicant",
      phone,
      password,
      saccoName: "Step-up Gate SACCO",
      saccoRegistration: registration
    });
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const request = await prisma.adminAccessRequest.findFirstOrThrow({
      where: { phoneHash: blindIndexPhone(phone), saccoRegistration: registration }
    });

    const unauthenticated = await app.post(`/api/v1/admin-access/requests/${request.id}/approve`).send({});
    assert.equal(unauthenticated.status, 401);
    const missingStepUp = await app.post(`/api/v1/admin-access/requests/${request.id}/approve`).set(auth(creatorToken)).send({});
    assert.equal(missingStepUp.status, 428, JSON.stringify(missingStepUp.body));
    assert.equal(missingStepUp.body.error.code, "MFA_ENROLLMENT_REQUIRED");
    assert.equal((await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: request.id } })).status, "PENDING");
    assert.equal(await prisma.sacco.count({ where: { registration } }), 0, "a failed authorization gate must not create the SACCO");
  } finally {
    env.MFA_REQUIRED_ROLES.splice(0, env.MFA_REQUIRED_ROLES.length, ...previousRoles);
  }
});

databaseTest("Creator rejection leaves the applicant unable to access a SACCO", async () => {
  if (!dbAvailable) return;
  const phone = `+254794${digits()}`;
  const registration = `${prefix}-REJECTED`.toUpperCase();
  const submitted = await app.post("/api/v1/admin-access/requests").send({
    name: "Rejected ITest Applicant",
    phone,
    password,
    saccoName: "Rejected ITest SACCO",
    saccoRegistration: registration
  });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const request = await prisma.adminAccessRequest.findFirstOrThrow({
    where: { phoneHash: blindIndexPhone(phone), saccoRegistration: registration }
  });
  assert.ok(request.userId);
  userIds.push(request.userId);
  const protectedSacco = await prisma.sacco.create({
    data: { name: "Protected ITest SACCO", registration: `${prefix}-PROTECTED`.toUpperCase(), active: true }
  });
  additionalSaccoIds.push(protectedSacco.id);
  assert.equal((await app.post(`/api/v1/admin-access/requests/${request.id}/reject`).set(auth(creatorToken)).send({})).status, 200);
  assert.equal((await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: request.id } })).status, "REJECTED");
  assert.equal(await prisma.sacco.count({ where: { registration } }), 0);
  const rejectedUser = await prisma.user.findUniqueOrThrow({
    where: { id: request.userId },
    select: { role: true, memberships: { select: { status: true } } }
  });
  assert.equal(rejectedUser.role, "SACCO_ADMIN");
  assert.deepEqual(rejectedUser.memberships, []);
  const rejectedLogin = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(rejectedLogin.status, 200, "the applicant may authenticate to view the rejected application");
  assert.equal(
    (await app.get(`/api/v1/saccos/${protectedSacco.id}`).set(auth(rejectedLogin.body.data.accessToken))).status,
    403,
    "a rejected applicant cannot access an unrelated SACCO dashboard"
  );
});

databaseTest("Creator-approved Admin access activates without SMS, then supports direct login and password recovery", async () => {
  if (!dbAvailable || !saccoId) return;

  const phone = `+254794${digits()}`;
  const requestPayload = {
    name: "Staff ITest Applicant",
    phone,
    password,
    email: "applicant@example.test",
    saccoName: "Staff ITest SACCO",
    saccoRegistration: `${prefix}-REG`.toUpperCase()
  };
  const concurrentRequests = await Promise.all([
    app.post("/api/v1/admin-access/requests").send(requestPayload),
    app.post("/api/v1/admin-access/requests").send(requestPayload)
  ]);
  assert.deepEqual(concurrentRequests.map(result => result.status).sort(), [201, 409], "duplicate requests submitted together must create only one application");
  const request = concurrentRequests.find(result => result.status === 201)!;
  assert.equal(request.status, 201, JSON.stringify(request.body));
  assert.equal(request.body.data.status, "PENDING");
  assert.equal("token" in request.body.data, false);
  assert.equal("invitationUrl" in request.body.data, false);
  const requestCode = request.body.data.requestCode as string;
  assert.ok(requestCode.length >= 32);

  const duplicate = await app.post("/api/v1/admin-access/requests").send({
    name: "Staff ITest Applicant",
    phone,
    password,
    saccoName: "Staff ITest SACCO",
    saccoRegistration: `${prefix}-REG`.toUpperCase()
  });
  assert.equal(duplicate.status, 409);

  const statusBefore = await app.post("/api/v1/admin-access/status").send({ requestCode });
  assert.equal(statusBefore.status, 200);
  assert.equal(statusBefore.body.data.status, "PENDING");
  assert.equal("activationInviteId" in statusBefore.body.data, false);

  const accessRequest = await prisma.adminAccessRequest.findFirstOrThrow({
    where: { phoneHash: blindIndexPhone(phone) }
  });
  assert.ok(accessRequest.userId);
  userIds.push(accessRequest.userId);
  additionalAdminId = accessRequest.userId;
  adminToken = await login(phone);
  assert.equal(
    await prisma.outboxMessage.count({ where: { dedupeKey: { startsWith: `admin-access-request:${accessRequest.id}:` } } }),
    0,
    "approval requests do not depend on provider-backed notifications"
  );

  const listed = await app.get("/api/v1/admin-access/requests").set(auth(creatorToken));
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.ok(listed.body.data.some((item: { id: string }) => item.id === accessRequest.id));
  const listedRequest = listed.body.data.find((item: { id: string }) => item.id === accessRequest.id);
  assert.equal(listedRequest.email, "applicant@example.test");
  assert.equal("statusTokenHash" in listedRequest, false);
  assert.equal("invitationUrl" in listedRequest, false);
  assert.equal((await app.get("/api/v1/admin-access/requests")).status, 401);
  assert.equal((await app.post(`/api/v1/admin-access/requests/${accessRequest.id}/invitation/reissue`).set(auth(adminToken)).send({})).status, 403);

  const approved = await app.post(`/api/v1/admin-access/requests/${accessRequest.id}/approve`).set(auth(creatorToken)).send({});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.status, "APPROVED");
  const linkedRequest = await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: accessRequest.id } });
  assert.equal(linkedRequest.saccoId, saccoId, "an existing active registration is linked rather than duplicated");
  assert.equal(await prisma.sacco.count({ where: { registration: `${prefix}-REG`.toUpperCase() } }), 1);
  assert.equal("token" in approved.body.data, false);
  const originalCode = activationCode(approved.body.data.activationCode);
  assert.ok(await prisma.auditEvent.findFirst({
    where: { action: "ADMIN_ACCESS_REQUEST_APPROVED", entityId: accessRequest.id }
  }));
  assert.ok(await prisma.auditEvent.findFirst({
    where: { action: "ADMIN_ACCESS_ACTIVATION_CODE_ISSUED", entityId: accessRequest.id }
  }));

  const reissues = await Promise.all([
    app.post(`/api/v1/admin-access/requests/${accessRequest.id}/invitation/reissue`).set(auth(creatorToken)).send({}),
    app.post(`/api/v1/admin-access/requests/${accessRequest.id}/invitation/reissue`).set(auth(creatorToken)).send({})
  ]);
  assert.deepEqual(reissues.map(result => result.status).sort(), [200, 409], "only one concurrent invitation reissue should be accepted");
  assert.ok(reissues.every(result => !("token" in (result.body.data ?? {}))), "reissue responses must not expose activation codes");
  const reissued = reissues.find(result => result.status === 200)!;
  const code = activationCode(reissued.body.data.activationCode);
  assert.equal((await app.post(`/api/v1/admin-access/requests/${accessRequest.id}/invitation/reissue`).set(auth(creatorToken)).send({})).status, 409, "a repeated reissue must wait for the cooldown");
  assert.equal((await app.post("/api/v1/admin-access/activate").set(auth(adminToken)).send({ activationCode: originalCode })).status, 404, "reissuing invalidates the previous code");

  const statusApproved = await app.post("/api/v1/admin-access/status").send({ requestCode });
  assert.equal(statusApproved.body.data.status, "APPROVED");
  assert.equal("activationCode" in statusApproved.body.data, false);

  const approvedRequest = await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: accessRequest.id } });
  assert.ok(approvedRequest.activationInviteId);
  assert.equal(code.replace(/-/g, "").length, 32);
  const storedInvite = await prisma.staffInvite.findUniqueOrThrow({ where: { id: approvedRequest.activationInviteId! } });
  assert.equal(storedInvite.tokenHash, hashInviteToken(code));
  assert.notEqual(storedInvite.tokenHash, code, "only the hashed invitation token is stored");
  const inviteOutbox = await prisma.outboxMessage.findUnique({ where: { dedupeKey: `staff-invite:${approvedRequest.activationInviteId}` } });
  assert.equal(inviteOutbox, null, "activation codes must not be stored in a provider outbox");
  assert.equal((await app.post("/api/v1/auth/invites/preview").send({ token: code })).status, 404);
  assert.equal((await app.post("/api/v1/auth/invites/accept").send({ token: code, password })).status, 404);

  const activated = await app.post("/api/v1/admin-access/activate").set(auth(adminToken)).send({ activationCode: code });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.equal(activated.body.data.status, "ACTIVATED");
  const subsequentLogin = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(subsequentLogin.status, 200, JSON.stringify(subsequentLogin.body));
  assert.equal((await app.post("/api/v1/admin-access/activate").set(auth(adminToken)).send({ activationCode: code })).status, 409, "an activation code cannot be reused");
  const statusActivated = await app.post("/api/v1/admin-access/status").send({ requestCode });
  assert.equal(statusActivated.body.data.status, "ACTIVATED");
  const activationAudit = await prisma.auditEvent.findFirst({
    where: { action: "ADMIN_ACCESS_ACTIVATED", entityId: accessRequest.id }
  });
  assert.ok(activationAudit, "activation must be recorded in the audit log");

  const resetRequested = await app.post("/api/v1/admin-access/password-reset/request").send({ phone });
  assert.equal(resetRequested.status, 202);
  assert.equal("code" in resetRequested.body.data, false);
  const resetToken = await prisma.passwordResetToken.findFirstOrThrow({
    where: { userId: accessRequest.userId!, usedAt: null },
    orderBy: { createdAt: "desc" }
  });
  const resetMessage = await prisma.outboxMessage.findUniqueOrThrow({ where: { dedupeKey: `password-reset:${resetToken.id}` } });
  const resetBody = decryptField(resetMessage.payloadEnc, "outbox:payload");
  const resetCode = resetBody.match(/\b[0-9A-Z]{4}(?:-[0-9A-Z]{4}){3}\b/)?.[0];
  assert.ok(resetCode, "reset code should only be present in the encrypted SMS outbox payload");
  assert.ok(!resetMessage.payloadEnc.includes(resetCode), "reset code must not be stored in plaintext");

  const oldAccessToken = adminToken;
  const newPassword = "Recovered-Admin-Password-2026!";
  const reset = await app.post("/api/v1/admin-access/password-reset/confirm").send({ phone, code: resetCode, password: newPassword });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  const revoked = await app.get("/api/v1/auth/me").set(auth(oldAccessToken));
  assert.equal(revoked.status, 401, "password reset should revoke all prior sessions");
  const oldPasswordLogin = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await app.post("/api/v1/auth/login").send({ phone, password: newPassword });
  assert.equal(newPasswordLogin.status, 200);
  adminToken = newPasswordLogin.body.data.accessToken as string;

  const recoveryPath = `/api/v1/admin-access/requests/${accessRequest.id}/password-reset/link`;
  assert.equal((await app.post(recoveryPath).send({})).status, 401);
  assert.equal((await app.post(recoveryPath).set(auth(adminToken)).send({})).status, 403);
  const recoveryLinkResponse = await app.post(recoveryPath).set(auth(creatorToken)).send({});
  assert.equal(recoveryLinkResponse.status, 200, JSON.stringify(recoveryLinkResponse.body));
  const recoveryUrl = new URL(recoveryLinkResponse.body.data.resetUrl);
  const recoveryToken = new URLSearchParams(recoveryUrl.hash.slice(1)).get("password-reset");
  assert.ok(recoveryToken);
  const recoveryTokenRow = await prisma.passwordResetToken.findUniqueOrThrow({ where: { tokenHash: hashInviteToken(recoveryToken!) } });
  assert.equal(recoveryTokenRow.tokenHash, hashInviteToken(recoveryToken!));
  assert.ok(recoveryTokenRow.expiresAt.getTime() - Date.now() <= 30 * 60 * 1000);
  assert.equal("token" in recoveryLinkResponse.body.data, false);
  assert.ok(await prisma.auditEvent.findFirst({
    where: { action: "AUTH_PASSWORD_RESET_LINK_ISSUED", entityId: accessRequest.userId! }
  }));
  const recoveredPassword = "Creator-Recovered-Admin-Password-2026!";
  const recovered = await app.post("/api/v1/admin-access/password-reset/confirm").send({
    phone,
    code: recoveryToken,
    password: recoveredPassword
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal((await app.post("/api/v1/admin-access/password-reset/confirm").send({
    phone,
    code: recoveryToken,
    password
  })).status, 400, "Creator recovery links can be used once");
  const recoveredLogin = await app.post("/api/v1/auth/login").send({ phone, password: recoveredPassword });
  assert.equal(recoveredLogin.status, 200);
  adminToken = recoveredLogin.body.data.accessToken as string;

  const unknownReset = await app.post("/api/v1/admin-access/password-reset/request").send({ phone: "+254700000000" });
  assert.equal(unknownReset.status, 202);
  assert.deepEqual(unknownReset.body.data, resetRequested.body.data, "recovery response must not reveal whether the account exists");
  adminToken = await login(phones.admin);
});

databaseTest("two Admins can sign in and use their own SACCO dashboards concurrently", async () => {
  if (!dbAvailable || !saccoId) return;
  const suffix = randomUUID().slice(0, 8);
  const secondSaccoId = `${prefix}-parallel-${suffix}`;
  const secondPhone = `+254793${digits()}`;
  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);
  let secondUserId: string | undefined;

  try {
    const secondSacco = await prisma.sacco.create({
      data: { id: secondSaccoId, name: "Parallel ITest SACCO", registration: `${prefix}-PAR-${suffix}`, active: true }
    });
    const secondUser = await prisma.user.create({
      data: { id: `${prefix}-parallel-user-${suffix}`, phone: secondPhone, displayName: "Parallel ITest Admin", role: "SACCO_ADMIN", passwordHash }
    });
    secondUserId = secondUser.id;
    await prisma.membership.create({ data: { userId: secondUser.id, saccoId: secondSacco.id, status: "ACTIVE" } });

    const [firstLogin, duplicateLogin, secondLogin] = await Promise.all([
      app.post("/api/v1/auth/login").send({ phone: phones.admin, password }),
      app.post("/api/v1/auth/login").send({ phone: phones.admin, password }),
      app.post("/api/v1/auth/login").send({ phone: secondPhone, password })
    ]);
    assert.equal(firstLogin.status, 200, JSON.stringify(firstLogin.body));
    assert.equal(duplicateLogin.status, 200, JSON.stringify(duplicateLogin.body));
    assert.equal(secondLogin.status, 200, JSON.stringify(secondLogin.body));
    assert.notEqual(firstLogin.body.data.refreshToken, duplicateLogin.body.data.refreshToken);
    assert.notEqual(firstLogin.body.data.refreshToken, secondLogin.body.data.refreshToken);

    const firstAuthorization = auth(firstLogin.body.data.accessToken);
    const duplicateAuthorization = auth(duplicateLogin.body.data.accessToken);
    const secondAuthorization = auth(secondLogin.body.data.accessToken);
    const [firstDashboard, duplicateDashboard, secondDashboard] = await Promise.all([
      app.get(`/api/v1/saccos/${saccoId}/vehicles`).set(firstAuthorization),
      app.get(`/api/v1/saccos/${saccoId}/vehicles`).set(duplicateAuthorization),
      app.get(`/api/v1/saccos/${secondSaccoId}/vehicles`).set(secondAuthorization)
    ]);
    assert.equal(firstDashboard.status, 200);
    assert.equal(duplicateDashboard.status, 200);
    assert.equal(secondDashboard.status, 200);

    const [firstCrossTenant, secondCrossTenant] = await Promise.all([
      app.get(`/api/v1/saccos/${secondSaccoId}`).set(firstAuthorization),
      app.get(`/api/v1/saccos/${saccoId}`).set(secondAuthorization)
    ]);
    assert.equal(firstCrossTenant.status, 403);
    assert.equal(secondCrossTenant.status, 403);
  } finally {
    if (secondUserId) {
      await prisma.session.deleteMany({ where: { userId: secondUserId } });
      await prisma.membership.deleteMany({ where: { userId: secondUserId } });
      await prisma.user.delete({ where: { id: secondUserId } });
    }
    await prisma.sacco.deleteMany({ where: { id: secondSaccoId } });
  }
});

databaseTest("Admin activation links expire and revoked links cannot be previewed or used", async () => {
  if (!dbAvailable || !saccoId) return;

  const expiredPhone = `+254792${digits()}`;
  const { accessRequest: expiredRequest, approved: expiredApproval, accountToken: expiredAccountToken } =
    await requestAndApproveAdmin("Expired ITest Admin", expiredPhone, `${prefix}-EXPIRED`.toUpperCase());
  const expiredCode = activationCode(expiredApproval.body.data.activationCode);
  const expiredRow = await prisma.adminAccessRequest.findUniqueOrThrow({ where: { id: expiredRequest.id } });
  assert.ok(expiredRow.activationInviteId);
  await prisma.staffInvite.update({
    where: { id: expiredRow.activationInviteId! },
    data: { expiresAt: new Date(Date.now() - 1_000) }
  });
  const expiredPreview = await app.post("/api/v1/admin-access/activate").set(auth(expiredAccountToken)).send({ activationCode: expiredCode });
  assert.equal(expiredPreview.status, 410);
  const genericPreview = await app.post("/api/v1/auth/invites/preview").send({ token: expiredCode });
  assert.equal(genericPreview.status, 404);
  const expiredAccept = await app.post("/api/v1/auth/invites/accept").send({ token: expiredCode, password });
  assert.equal(expiredAccept.status, 404);

  const revokedPhone = `+254791${digits()}`;
  const { accessRequest: revokedRequest, approved: revokedApproval, accountToken: revokedAccountToken } =
    await requestAndApproveAdmin("Revoked ITest Admin", revokedPhone, `${prefix}-REVOKED`.toUpperCase());
  const revokedCode = activationCode(revokedApproval.body.data.activationCode);
  assert.equal((await app.post(`/api/v1/admin-access/requests/${revokedRequest.id}/invitation/revoke`).send({})).status, 401);
  assert.equal((await app.post(`/api/v1/admin-access/requests/${revokedRequest.id}/invitation/revoke`).set(auth(revokedAccountToken)).send({})).status, 403);
  const revoked = await app.post(`/api/v1/admin-access/requests/${revokedRequest.id}/invitation/revoke`).set(auth(creatorToken)).send({});
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.data.revoked, true);
  assert.equal((await app.post("/api/v1/admin-access/activate").set(auth(revokedAccountToken)).send({ activationCode: revokedCode })).status, 404);
  assert.equal((await app.post("/api/v1/auth/invites/preview").send({ token: revokedCode })).status, 404);
  assert.equal((await app.post("/api/v1/auth/invites/accept").send({ token: revokedCode, password })).status, 404);
  assert.ok(await prisma.auditEvent.findFirst({
    where: { action: "ADMIN_ACCESS_INVITATION_REVOKED", entityId: revokedRequest.id }
  }));
});

databaseTest("an admin cannot appoint another admin, but can invite a dispatcher", async () => {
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
  assert.equal(created.body.data.smsQueued, true);
  assert.equal("token" in created.body.data, false);

  const pending = await app.get(`/api/v1/saccos/${saccoId}/staff/invites`).set(auth(adminToken));
  assert.equal(pending.status, 200);
  assert.equal(pending.body.data.total, 1, JSON.stringify(pending.body.data.invites));
  assert.match(pending.body.data.invites[0].phoneMasked, /^2547\*\*\*\d{3}$/);

  const accepted = await app.post("/api/v1/auth/invites/accept").send({ token: await inviteCode(created.body.data.id), password });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  dispatcherToken = accepted.body.data.accessToken;
  dispatcherId = accepted.body.data.user.id;
  userIds.push(dispatcherId);

  const roster = await app.get(`/api/v1/saccos/${saccoId}/staff`).set(auth(adminToken));
  assert.equal(roster.status, 200);
  assert.equal(roster.body.data.total, 3);
  const self = roster.body.data.members.find((member: { isSelf: boolean }) => member.isSelf);
  assert.equal(self.membershipStatus, "ACTIVE");

  const dispatcherInvite = await app
    .post(`/api/v1/saccos/${saccoId}/staff/invites`)
    .set(auth(dispatcherToken))
    .send({ role: "CONDUCTOR", phone: phones.driver, displayName: "Nope" });
  assert.equal(dispatcherInvite.status, 403);
});

databaseTest("driver invites require a licence and accept into the roster", async () => {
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

  assert.equal("token" in created.body.data, false);
  const accepted = await app.post("/api/v1/auth/invites/accept").send({ token: await inviteCode(created.body.data.id), password });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  driverUserId = accepted.body.data.user.id;
  userIds.push(driverUserId);

  const driver = await prisma.driver.findUnique({ where: { userId: driverUserId }, select: { licenseNo: true } });
  assert.equal(driver?.licenseNo, `${prefix}-DL`.toUpperCase());

  const roster = await app.get(`/api/v1/saccos/${saccoId}/staff`).set(auth(adminToken));
  const driverRow = roster.body.data.members.find((member: { userId: string }) => member.userId === driverUserId);
  assert.equal(driverRow.driver.licenseNo, `${prefix}-DL`.toUpperCase());
});

databaseTest("an Admin can invite and activate a driver through a private link when SMS is unavailable", async () => {
  if (!dbAvailable || !saccoId) return;

  const previous = { apiKey: env.AT_API_KEY, username: env.AT_USERNAME };
  env.AT_API_KEY = undefined;
  env.AT_USERNAME = undefined;
  const phone = `+254790${digits()}`;
  try {
    assert.equal((await app.post(`/api/v1/saccos/${saccoId}/staff/invites`).send({
      role: "DRIVER",
      phone,
      displayName: "Private Link Driver",
      licenseNo: `${prefix}-D2`
    })).status, 401, "unauthenticated users cannot issue driver invitations");
    const created = await app
      .post(`/api/v1/saccos/${saccoId}/staff/invites`)
      .set(auth(adminToken))
      .send({ role: "DRIVER", phone, displayName: "Private Link Driver", licenseNo: `${prefix}-D2` });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.data.smsQueued, false);
    assert.equal(typeof created.body.data.invitationUrl, "string");
    assert.equal("token" in created.body.data, false);

    const token = activationToken(created.body.data.invitationUrl);
    const invite = await prisma.staffInvite.findUniqueOrThrow({ where: { id: created.body.data.id } });
    assert.equal(invite.tokenHash, hashInviteToken(token));
    assert.notEqual(invite.tokenHash, token, "only a token hash is stored");
    assert.equal(await prisma.outboxMessage.findUnique({ where: { dedupeKey: `staff-invite:${invite.id}` } }), null);

    const publicListing = await app.get(`/api/v1/saccos/${saccoId}/staff/invites`).set(auth(adminToken));
    assert.equal(publicListing.status, 200);
    assert.equal("invitationUrl" in publicListing.body.data.invites[0], false, "ordinary invite listings must not expose raw tokens");

    const preview = await app.post("/api/v1/auth/invites/preview").send({ token });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.data.role, "DRIVER");
    assert.equal(preview.body.data.saccoName, "Staff ITest SACCO");
    assert.equal((await app.post("/api/v1/auth/login").send({ phone, password })).status, 401, "a driver cannot sign in before accepting the Admin's invitation");
    assert.equal((await app.post("/api/v1/auth/invites/accept").send({ token, password })).status, 201);

    const driver = await prisma.user.findFirstOrThrow({ where: { phone }, select: { id: true, role: true } });
    driverUserId = driver.id;
    userIds.push(driver.id);
    assert.equal(driver.role, "DRIVER");
    assert.equal((await app.post("/api/v1/auth/login").send({ phone, password })).status, 200);
    assert.equal((await app.post("/api/v1/auth/invites/accept").send({ token, password })).status, 404, "driver activation links are single-use");
    assert.ok(await prisma.auditEvent.findFirst({
      where: { action: "STAFF_INVITE_PROVIDER_UNAVAILABLE", entityId: invite.id }
    }));
  } finally {
    env.AT_API_KEY = previous.apiKey;
    env.AT_USERNAME = previous.username;
  }
});

databaseTest("vehicles can be assigned to and unassigned from an active driver", async () => {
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

databaseTest("suspending a membership blocks that member and the last admin is protected", async () => {
  if (!dbAvailable) return;

  const me = await app.get("/api/v1/auth/me").set(auth(adminToken));
  const adminId = me.body.data.id as string;

  const selfChange = await app.patch(`/api/v1/saccos/${saccoId}/staff/${adminId}`).set(auth(adminToken)).send({ status: "SUSPENDED" });
  assert.equal(selfChange.status, 400);
  assert.equal(selfChange.body.error.code, "STAFF_SELF_CHANGE");

  const suspended = await app.patch(`/api/v1/saccos/${saccoId}/staff/${dispatcherId}`).set(auth(adminToken)).send({ status: "SUSPENDED" });
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body));

  const blocked = await app.get(`/api/v1/saccos/${saccoId}/staff`).set(auth(dispatcherToken));
  assert.equal(blocked.status, 401);
  const revokedSession = await app.get("/api/v1/auth/me").set(auth(dispatcherToken));
  assert.equal(revokedSession.status, 401);

  const otherAdminSuspended = await app.patch(`/api/v1/saccos/${saccoId}/staff/${additionalAdminId}`).set(auth(creatorToken)).send({ status: "SUSPENDED" });
  assert.equal(otherAdminSuspended.status, 200, JSON.stringify(otherAdminSuspended.body));
  const lastAdmin = await app.patch(`/api/v1/saccos/${saccoId}/staff/${adminId}`).set(auth(creatorToken)).send({ status: "SUSPENDED" });
  assert.equal(lastAdmin.status, 409);
  assert.equal(lastAdmin.body.error.code, "STAFF_LAST_ADMIN");
});
