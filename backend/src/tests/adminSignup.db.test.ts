import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";

const app = supertest(createApp());
const prefix = `itest-admin-signup-${randomUUID().slice(0, 8)}`;
const password = "AdminSignup-TestPass1!";
const digits = () => randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0");
let dbAvailable = false;
let creatorToken = "";
const userIds: string[] = [];
const saccoIds: string[] = [];
const reviewMarkerHashes: string[] = [];

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.log("# Admin signup integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const creator = await prisma.user.create({
    data: {
      id: `${prefix}-creator`,
      phone: `+254799${digits()}`,
      displayName: "Admin Signup ITest Creator",
      role: "CREATOR",
      passwordHash: await hashPassword(password)
    }
  });
  userIds.push(creator.id);
  const login = await app.post("/api/v1/auth/login").send({ phone: creator.phone, password });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  creatorToken = login.body.data.accessToken as string;
});

after(async () => {
  if (!dbAvailable) return;
  try {
    if (reviewMarkerHashes.length) {
      await prisma.rateLimitBucket.deleteMany({
        where: { scope: "admin-signup-reviewed", keyHash: { in: reviewMarkerHashes } }
      });
    }
    await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
    if (saccoIds.length) {
      await prisma.membership.deleteMany({ where: { saccoId: { in: saccoIds } } });
      await prisma.sacco.deleteMany({ where: { id: { in: saccoIds } } });
    }
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  } finally {
    await prisma.$disconnect();
  }
});

test("Creator approval grants a SACCO only after review and rejection clears the pending request", async () => {
  if (!dbAvailable) return;

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const applicant = await prisma.user.create({
    data: {
      phone: `+254798${digits()}`,
      displayName: "Admin Signup ITest Applicant",
      role: "SACCO_ADMIN",
      passwordHash: await hashPassword(password)
    }
  });
  userIds.push(applicant.id);
  const request = await prisma.auditEvent.create({
    data: {
      actorId: applicant.id,
      action: "ADMIN_SIGNUP_REQUESTED",
      entity: "User",
      entityId: applicant.id,
      metadata: { saccoName: `${prefix} SACCO`, registration: `${prefix}-reg` }
    }
  });
  reviewMarkerHashes.push(createHash("sha256").update(request.id).digest("hex"));

  const pendingLogin = await app.post("/api/v1/auth/login").send({ phone: applicant.phone, password });
  assert.equal(pendingLogin.status, 200, JSON.stringify(pendingLogin.body));
  const pendingSacco = await prisma.sacco.create({
    data: { name: `${prefix} Pending`, registration: `${prefix}-pending` }
  });
  saccoIds.push(pendingSacco.id);
  assert.equal(
    (await app.get(`/api/v1/saccos/${pendingSacco.id}`).set(auth(pendingLogin.body.data.accessToken))).status,
    403,
    "a pending applicant can sign in but cannot access a SACCO before approval"
  );

  const listed = await app.get("/api/v1/saccos/admin-signup-requests").set(auth(creatorToken));
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.ok(listed.body.data.requests.some((item: { id: string }) => item.id === applicant.id));

  const approved = await app.post(`/api/v1/saccos/${applicant.id}/admin-signup-approval`).set(auth(creatorToken));
  assert.equal(approved.status, 201, JSON.stringify(approved.body));
  const approvedSaccoId = approved.body.data.sacco.id as string;
  saccoIds.push(approvedSaccoId);

  const reLogin = await app.post("/api/v1/auth/login").send({ phone: applicant.phone, password });
  assert.equal(reLogin.status, 200, JSON.stringify(reLogin.body));
  assert.equal(reLogin.body.data.user.role, "SACCO_ADMIN");

  const replay = await app.post(`/api/v1/saccos/${applicant.id}/admin-signup-approval`).set(auth(creatorToken));
  assert.equal(replay.status, 409);

  const rejectedApplicant = await prisma.user.create({
    data: {
      phone: `+254797${digits()}`,
      displayName: "Admin Signup ITest Rejected",
      role: "SACCO_ADMIN",
      passwordHash: await hashPassword(password)
    }
  });
  userIds.push(rejectedApplicant.id);
  const rejectedRequest = await prisma.auditEvent.create({
    data: {
      actorId: rejectedApplicant.id,
      action: "ADMIN_SIGNUP_REQUESTED",
      entity: "User",
      entityId: rejectedApplicant.id,
      metadata: { saccoName: `${prefix} Rejected`, registration: `${prefix}-rejected` }
    }
  });
  reviewMarkerHashes.push(createHash("sha256").update(rejectedRequest.id).digest("hex"));
  const rejected = await app.post(`/api/v1/saccos/${rejectedApplicant.id}/admin-signup-rejection`).set(auth(creatorToken));
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  const remaining = await app.get("/api/v1/saccos/admin-signup-requests").set(auth(creatorToken));
  assert.equal(remaining.body.data.requests.some((item: { id: string }) => item.id === rejectedApplicant.id), false);
});
