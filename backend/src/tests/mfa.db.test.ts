/**
 * Database-backed MFA / step-up integration tests.
 * Rows use the `itest-mfa-` prefix and are removed after the run.
 * Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { env } from "../config/env.js";
import { HttpError } from "../http/errors.js";
import { createStepUpMiddleware } from "../modules/auth/mfa/stepUp.js";
import { totpCode, totpStep } from "../security/totp.js";

const app = supertest(createApp());
const password = "MfaTest-Passw0rd!";
const prefix = `itest-mfa-${randomUUID().slice(0, 8)}`;

let dbAvailable = false;
const userIds: string[] = [];
let saccoId: string | undefined;

const creator = { id: "", phone: "", token: "", secret: "", recoveryCodes: [] as string[] };
const admin = { id: "", phone: "", token: "", secret: "", recoveryCodes: [] as string[] };
const issuedRecoveryCodes: string[] = [];

function code(secret: string, offset = 0): string {
  return totpCode(secret, totpStep() + offset);
}

function wrongCode(secret: string): string {
  return String((Number(code(secret)) + 1) % 1_000_000).padStart(6, "0");
}

async function login(phone: string): Promise<string> {
  const res = await app.post("/api/v1/auth/login").send({ phone, password });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  return res.body.data.accessToken as string;
}

function runStepUp(handler: ReturnType<typeof createStepUpMiddleware>, auth: { userId: string; role: string }): Promise<unknown> {
  const req = { auth: { ...auth, sessionId: "itest-session" } } as unknown as Request;
  return new Promise((resolve) => {
    void handler(req, {} as never, (error?: unknown) => resolve(error));
  });
}

function expectHttpError(error: unknown, status: number, codeName: string) {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  assert.equal(error.statusCode, status);
  assert.equal(error.code, codeName);
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# MFA integration tests skipped: database unavailable");
    return;
  }

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword(password);

  const sacco = await prisma.sacco.create({
    data: { id: `${prefix}-sacco`, name: "MFA ITest SACCO", registration: `${prefix}-REG`, active: true, plan: "PREMIUM" }
  });
  saccoId = sacco.id;

  const creatorUser = await prisma.user.create({
    data: { id: `${prefix}-creator`, phone: `+2547991${randomUUID().replace(/\D/g, "").slice(0, 5)}`, displayName: "MFA ITest Creator", role: "CREATOR", passwordHash }
  });
  const adminUser = await prisma.user.create({
    data: { id: `${prefix}-admin`, phone: `+2547992${randomUUID().replace(/\D/g, "").slice(0, 5)}`, displayName: "MFA ITest Admin", role: "SACCO_ADMIN", passwordHash }
  });
  userIds.push(creatorUser.id, adminUser.id);
  await prisma.membership.create({ data: { userId: adminUser.id, saccoId: sacco.id, status: "ACTIVE" } });

  Object.assign(creator, { id: creatorUser.id, phone: creatorUser.phone });
  Object.assign(admin, { id: adminUser.id, phone: adminUser.phone });
});

after(async () => {
  if (!dbAvailable) { await prisma.$disconnect(); return; }
  try {
    if (saccoId) {
      await prisma.membership.deleteMany({ where: { saccoId } });
      await prisma.sacco.deleteMany({ where: { id: saccoId } });
    }
    if (userIds.length > 0) {
      await prisma.stepUpGrant.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.mfaRecoveryCode.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.mfaFactor.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.auditEvent.deleteMany({ where: { actorId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  } finally {
    await prisma.$disconnect();
  }
});

test("status reports no authenticator, and MFA endpoints are never cached", async () => {
  if (!dbAvailable) return;
  creator.token = await login(creator.phone);
  const res = await app.get("/api/v1/auth/mfa/status").set("Authorization", `Bearer ${creator.token}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { enrolled: false, verified: false, types: [], recoveryCodes: { remaining: 0, total: 0 } });
  assert.equal(res.headers["cache-control"], "no-store");
});

test("enrollment returns the secret once and stores it encrypted at rest", async () => {
  if (!dbAvailable) return;
  const res = await app.post("/api/v1/auth/mfa/enroll").set("Authorization", `Bearer ${creator.token}`);
  assert.equal(res.status, 200);
  creator.secret = res.body.data.secret;
  assert.match(creator.secret, /^[A-Z2-7]{32}$/);
  assert.ok(String(res.body.data.otpauthUri).startsWith("otpauth://totp/"));

  const rows = await prisma.$queryRaw<Array<{ secretEnc: string }>>`
    SELECT "secretEnc" FROM "MfaFactor" WHERE "userId" = ${creator.id}
  `;
  assert.equal(rows.length, 1);
  const stored = rows[0];
  assert.ok(stored, "expected a stored factor");
  assert.ok(stored.secretEnc.startsWith("v1:"), "secret must be an AES-GCM envelope");
  assert.equal(stored.secretEnc.includes(creator.secret), false);

  const status = await app.get("/api/v1/auth/mfa/status").set("Authorization", `Bearer ${creator.token}`);
  assert.equal(status.body.data.enrolled, true);
  assert.equal(status.body.data.verified, false);
});

test("enrollment rejects a wrong code and accepts the next one", async () => {
  if (!dbAvailable) return;
  const wrong = await app.post("/api/v1/auth/mfa/verify-enrollment")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: wrongCode(creator.secret) });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, "MFA_CODE_INVALID");

  const ok = await app.post("/api/v1/auth/mfa/verify-enrollment")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: code(creator.secret, -1) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.verified, true);
  creator.recoveryCodes = ok.body.data.recoveryCodes;
  issuedRecoveryCodes.push(...creator.recoveryCodes);
  assert.equal(creator.recoveryCodes.length, 10);
  for (const recoveryCode of creator.recoveryCodes) assert.match(recoveryCode, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);

  const storedCodes = await prisma.mfaRecoveryCode.findMany({ where: { userId: creator.id } });
  assert.equal(storedCodes.length, 10);
  for (const storedCode of storedCodes) {
    assert.match(storedCode.codeHash, /^[0-9a-f]{64}$/);
    assert.equal(creator.recoveryCodes.includes(storedCode.codeHash), false);
  }
  const storedSerialized = JSON.stringify(storedCodes);
  for (const recoveryCode of creator.recoveryCodes) assert.equal(storedSerialized.includes(recoveryCode), false);

  const status = await app.get("/api/v1/auth/mfa/status").set("Authorization", `Bearer ${creator.token}`);
  assert.deepEqual(status.body.data.recoveryCodes, { remaining: 10, total: 10 });

  const again = await app.post("/api/v1/auth/mfa/enroll").set("Authorization", `Bearer ${creator.token}`);
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "MFA_ALREADY_ENROLLED");
});

test("challenge mints a single-use grant and rejects a replayed code", async () => {
  if (!dbAvailable) return;
  const current = code(creator.secret);

  const mint = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: current, scope: "payments.integration.probe" });
  assert.equal(mint.status, 200, JSON.stringify(mint.body));
  assert.equal(mint.body.data.scope, "payments.integration.probe");

  const replay = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: current, scope: "payments.integration.probe" });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, "MFA_CODE_INVALID");

  const malformed = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: "12345", scope: "payments.integration.probe" });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, "VALIDATION_ERROR");
});

test("step-up middleware allows a grant once, then demands a fresh challenge", async () => {
  if (!dbAvailable) return;
  const gate = createStepUpMiddleware("payments.integration.probe", ["CREATOR"]);

  const first = await runStepUp(gate, { userId: creator.id, role: "CREATOR" });
  assert.equal(first, undefined, "a valid grant must pass the gate");

  const second = await runStepUp(gate, { userId: creator.id, role: "CREATOR" });
  expectHttpError(second, 428, "MFA_STEP_UP_REQUIRED");

  const otherRole = createStepUpMiddleware("payments.integration.probe", ["SACCO_ADMIN"]);
  const passesThrough = await runStepUp(otherRole, { userId: creator.id, role: "CREATOR" });
  assert.equal(passesThrough, undefined, "roles outside MFA_REQUIRED_ROLES are unaffected");
});

test("a recovery code mints one grant and cannot be replayed", async () => {
  if (!dbAvailable) return;
  const recoveryCode = creator.recoveryCodes[0]!;

  const mint = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: recoveryCode, scope: "staff.manage" });
  assert.equal(mint.status, 200, JSON.stringify(mint.body));
  assert.equal(mint.body.data.scope, "staff.manage");

  const replay = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: recoveryCode, scope: "staff.manage" });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, "MFA_CODE_INVALID");

  const status = await app.get("/api/v1/auth/mfa/status").set("Authorization", `Bearer ${creator.token}`);
  assert.deepEqual(status.body.data.recoveryCodes, { remaining: 9, total: 10 });
  const consumed = await prisma.mfaRecoveryCode.count({ where: { userId: creator.id, usedAt: { not: null } } });
  assert.equal(consumed, 1);
});

test("regeneration needs a fresh authenticator code and invalidates the old set", async () => {
  if (!dbAvailable) return;
  const stale = creator.recoveryCodes[1]!;

  const wrong = await app.post("/api/v1/auth/mfa/recovery-codes/regenerate")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: wrongCode(creator.secret) });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, "MFA_CODE_INVALID");

  const rotated = await app.post("/api/v1/auth/mfa/recovery-codes/regenerate")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: code(creator.secret, 1) });
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
  const fresh = rotated.body.data.recoveryCodes as string[];
  issuedRecoveryCodes.push(...fresh);
  assert.equal(fresh.length, 10);
  assert.equal(fresh.some((candidate) => creator.recoveryCodes.includes(candidate)), false);

  const oldCode = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: stale, scope: "staff.manage" });
  assert.equal(oldCode.status, 401, "the previous code set must stop working");

  const newCode = await app.post("/api/v1/auth/mfa/challenge")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: fresh[0], scope: "staff.manage" });
  assert.equal(newCode.status, 200, JSON.stringify(newCode.body));

  creator.recoveryCodes = fresh;
  const status = await app.get("/api/v1/auth/mfa/status").set("Authorization", `Bearer ${creator.token}`);
  assert.deepEqual(status.body.data.recoveryCodes, { remaining: 9, total: 10 });
});

test("a recovery code can disable MFA and revokes the remaining codes", async () => {
  if (!dbAvailable) return;

  const ok = await app.post("/api/v1/auth/mfa/disable")
    .set("Authorization", `Bearer ${creator.token}`)
    .send({ code: creator.recoveryCodes[2] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.data, { enrolled: false, verified: false, types: [], recoveryCodes: { remaining: 0, total: 0 } });

  const remaining = await prisma.mfaRecoveryCode.count({ where: { userId: creator.id } });
  assert.equal(remaining, 0);
  const factors = await prisma.mfaFactor.count({ where: { userId: creator.id, revokedAt: null } });
  assert.equal(factors, 0);
});

test("the disburse route requires enrollment and step-up when the role is enforced", async () => {
  if (!dbAvailable) return;
  admin.token = await login(admin.phone);

  const enforced = createStepUpMiddleware("finance.disburse", ["SACCO_ADMIN"]);
  expectHttpError(await runStepUp(enforced, { userId: admin.id, role: "SACCO_ADMIN" }), 428, "MFA_ENROLLMENT_REQUIRED");

  const enroll = await app.post("/api/v1/auth/mfa/enroll").set("Authorization", `Bearer ${admin.token}`);
  assert.equal(enroll.status, 200);
  admin.secret = enroll.body.data.secret;
  const verify = await app.post("/api/v1/auth/mfa/verify-enrollment")
    .set("Authorization", `Bearer ${admin.token}`)
    .send({ code: code(admin.secret, -1) });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  admin.recoveryCodes = verify.body.data.recoveryCodes;
  issuedRecoveryCodes.push(...admin.recoveryCodes);
  assert.equal(admin.recoveryCodes.length, 10);

  env.MFA_REQUIRED_ROLES.push("SACCO_ADMIN");
  try {
    const noGrant = await app.post(`/api/v1/saccos/${saccoId}/finance/disburse`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({});
    assert.equal(noGrant.status, 428);
    assert.equal(noGrant.body.error.code, "MFA_STEP_UP_REQUIRED");

    const challenge = await app.post("/api/v1/auth/mfa/challenge")
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ code: code(admin.secret), scope: "finance.disburse" });
    assert.equal(challenge.status, 200, JSON.stringify(challenge.body));

    const withGrant = await app.post(`/api/v1/saccos/${saccoId}/finance/disburse`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({});
    assert.equal(withGrant.status, 400, "step-up must pass and body validation must run");
    assert.equal(withGrant.body.error.code, "VALIDATION_ERROR");
  } finally {
    const index = env.MFA_REQUIRED_ROLES.indexOf("SACCO_ADMIN");
    if (index >= 0) env.MFA_REQUIRED_ROLES.splice(index, 1);
  }
});

test("disable needs a current code, revokes the factor, and clears grants", async () => {
  if (!dbAvailable) return;

  const wrong = await app.post("/api/v1/auth/mfa/disable")
    .set("Authorization", `Bearer ${admin.token}`)
    .send({ code: wrongCode(admin.secret) });
  assert.equal(wrong.status, 401);

  const ok = await app.post("/api/v1/auth/mfa/disable")
    .set("Authorization", `Bearer ${admin.token}`)
    .send({ code: code(admin.secret, 1) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.data, { enrolled: false, verified: false, types: [], recoveryCodes: { remaining: 0, total: 0 } });

  const status = await app.get("/api/v1/auth/mfa/status").set("Authorization", `Bearer ${admin.token}`);
  assert.equal(status.body.data.enrolled, false);
  const grants = await prisma.stepUpGrant.count({ where: { userId: admin.id, consumedAt: null } });
  assert.equal(grants, 0);
  const codes = await prisma.mfaRecoveryCode.count({ where: { userId: admin.id } });
  assert.equal(codes, 0);

  const enforced = createStepUpMiddleware("finance.disburse", ["SACCO_ADMIN"]);
  expectHttpError(await runStepUp(enforced, { userId: admin.id, role: "SACCO_ADMIN" }), 428, "MFA_ENROLLMENT_REQUIRED");
});

test("MFA lifecycle writes durable audit events without secrets or codes", async () => {
  if (!dbAvailable) return;
  const actions = [
    "MFA_ENROLLED",
    "MFA_VERIFIED",
    "MFA_CHALLENGE_OK",
    "MFA_CHALLENGE_FAILED",
    "MFA_STEP_UP_CONSUMED",
    "MFA_RECOVERY_CODES_ISSUED",
    "MFA_RECOVERY_USED",
    "MFA_DISABLED"
  ];
  const events = await prisma.auditEvent.findMany({
    where: { actorId: { in: userIds }, action: { in: actions } },
    select: { action: true, metadata: true }
  });
  for (const action of actions) {
    assert.ok(events.some((event) => event.action === action), `missing audit action ${action}`);
  }
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(creator.secret), false);
  assert.equal(serialized.includes(admin.secret), false);
  assert.equal(issuedRecoveryCodes.length, 30);
  for (const recoveryCode of issuedRecoveryCodes) assert.equal(serialized.includes(recoveryCode), false);
});
