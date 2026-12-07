import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { prisma } from "../db/prisma.js";
import { blindIndexPhone } from "../security/fieldCrypto.js";

const app = supertest(createApp());
const prefix = `itest-passenger-register-${randomUUID().slice(0, 8)}`;
const phone = `+254712${randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "0")}`;
let dbAvailable = false;
let userId: string | null = null;

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.log("# Passenger registration integration test skipped: database unavailable");
  }
});

after(async () => {
  if (!dbAvailable) return;
  if (userId) {
    await prisma.auditEvent.deleteMany({ where: { actorId: userId, action: "AUTH_PASSENGER_REGISTERED" } });
    await prisma.session.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  }
  await prisma.$disconnect();
});

test("passenger can register once and immediately sign in; phone variants cannot create duplicates", async (context) => {
  if (!dbAvailable) return context.skip("database unavailable");

  const input = { name: `${prefix} Passenger`, phone, password: "PassengerTest-Passw0rd!" };
  const [first, concurrent] = await Promise.all([
    app.post("/api/v1/auth/register").send(input),
    app.post("/api/v1/auth/register").send({ ...input, phone: phone.replace("+254", "0") })
  ]);
  const created = [first, concurrent].find(response => response.status === 201);
  const duplicate = [first, concurrent].find(response => response.status === 409);

  assert.ok(created, `one registration should succeed: ${JSON.stringify([first.body, concurrent.body])}`);
  assert.ok(duplicate, `the same phone must not register twice: ${JSON.stringify([first.body, concurrent.body])}`);
  assert.equal(created.body.data.user.role, "PASSENGER");
  assert.equal(created.body.data.user.displayName, input.name);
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
