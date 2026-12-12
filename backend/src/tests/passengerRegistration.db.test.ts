import { createHash, randomUUID } from "node:crypto";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { env } from "../config/env.js";
import { blindIndexPhone, decryptField } from "../security/fieldCrypto.js";

const app = supertest(createApp());
const prefix = `itest-passenger-register-${randomUUID().slice(0, 8)}`;
const phone = `+254712${randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0")}`;
let dbAvailable = false;
let userId: string | null = null;
let challengeId: string | null = null;
let previousSmsConfig: { apiKey: string | undefined; username: string | undefined } | null = null;

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.log("# Passenger registration integration test skipped: database unavailable");
    return;
  }
  previousSmsConfig = { apiKey: env.AT_API_KEY, username: env.AT_USERNAME };
  env.AT_API_KEY = "integration-test-key";
  env.AT_USERNAME = "sandbox";
});

after(async () => {
  if (!dbAvailable) return;
  try {
    if (challengeId) {
      await prisma.outboxMessage.deleteMany({ where: { dedupeKey: `passenger-signup:${challengeId}` } });
      await prisma.rateLimitBucket.deleteMany({
        where: {
          scope: "passenger-signup-consumed",
          keyHash: createHash("sha256").update(challengeId).digest("hex")
        }
      });
    }
    if (userId) {
      await prisma.auditEvent.deleteMany({
        where: { actorId: userId, action: { in: ["PASSENGER_ACCOUNT_REGISTERED", "PASSENGER_ACCOUNT_CLAIMED"] } }
      });
      await prisma.session.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  } finally {
    await prisma.$disconnect();
    if (previousSmsConfig) {
      env.AT_API_KEY = previousSmsConfig.apiKey;
      env.AT_USERNAME = previousSmsConfig.username;
    }
  }
});

test("passenger can register with a one-time SMS code and phone variants cannot create duplicates", async (context) => {
  if (!dbAvailable) return context.skip("database unavailable");

  const input = { displayName: `${prefix} Passenger`, phone, password: "PassengerTest-Passw0rd!" };
  const codeRequest = await app.post("/api/v1/auth/passenger/register/code").send({ phone });
  assert.equal(codeRequest.status, 202, JSON.stringify(codeRequest.body));
  const challengeToken = codeRequest.body.data.challengeToken as string;
  const tokenPayload = challengeToken.split(".")[1];
  assert.ok(tokenPayload, "signup challenge must be a signed token");
  challengeId = JSON.parse(Buffer.from(tokenPayload, "base64url").toString("utf8")).jti as string;

  const message = await prisma.outboxMessage.findUnique({ where: { dedupeKey: `passenger-signup:${challengeId}` } });
  assert.ok(message, "verification SMS should be durably queued");
  const smsBody = decryptField(message.payloadEnc, "outbox:payload");
  const code = smsBody.match(/\b\d{6}\b/)?.[0];
  assert.ok(code, "queued verification message should contain a 6-digit code");

  const [first, concurrent] = await Promise.all([
    app.post("/api/v1/auth/passenger/register").send({ ...input, challengeToken, code }),
    app.post("/api/v1/auth/passenger/register").send({
      ...input,
      phone: phone.replace("+254", "0"),
      challengeToken,
      code
    })
  ]);
  const created = [first, concurrent].find(response => response.status === 201);
  const duplicate = [first, concurrent].find(response => response.status === 409);

  assert.ok(created, `one registration should succeed: ${JSON.stringify([first.body, concurrent.body])}`);
  assert.ok(duplicate, `the same one-time challenge must not register twice: ${JSON.stringify([first.body, concurrent.body])}`);
  assert.equal(created.body.data.user.role, "PASSENGER");
  assert.equal(created.body.data.user.displayName, input.displayName);
  assert.ok(created.body.data.accessToken);
  assert.ok(created.body.data.refreshToken);

  const user = await prisma.user.findUnique({ where: { phoneHash: blindIndexPhone(phone) }, select: { id: true, passwordHash: true, role: true } });
  assert.ok(user);
  userId = user.id;
  assert.equal(user.role, "PASSENGER");
  assert.notEqual(user.passwordHash, input.password);

  const profile = await app.get("/api/v1/auth/me").set("Authorization", `Bearer ${created.body.data.accessToken}`);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.data.id, user.id);
  assert.equal(profile.body.data.role, "PASSENGER");
});
