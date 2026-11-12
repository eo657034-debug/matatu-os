/**
 * Database-backed tests for durable rate limiting and lockouts.
 * Every row created here carries the `itest-hardening-` prefix and is removed
 * after the run. Skipped automatically when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import supertest from "supertest";
import { createApp } from "../app.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { DurableLoginAttemptTracker } from "../modules/auth/durableAttempts.js";
import { LOGIN_LOCKOUT_MS, MAX_FAILED_LOGIN_ATTEMPTS } from "../modules/auth/loginAttempts.js";
import { createPrismaRateLimitStore } from "../security/prismaRateLimitStore.js";

const prefix = `itest-hardening-${randomUUID().slice(0, 8)}`;
const uniqueScope = (name: string) => `${prefix}-${name}-${randomUUID().slice(0, 6)}`;

let dbAvailable = false;

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
    console.log("# Hardening integration tests skipped: database unavailable");
  }
});

after(async () => {
  if (!dbAvailable) return;
  await prisma.authLockout.deleteMany({ where: { scope: { startsWith: prefix } } });
  await prisma.rateLimitBucket.deleteMany({ where: { scope: { startsWith: prefix } } });
  await prisma.$disconnect();
});

test("failed logins lock durably, survive a new tracker instance, and store only hashes", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const scope = uniqueScope("lockout");
  const key = "203.0.113.10:254700000001";
  const tracker = new DurableLoginAttemptTracker(scope);

  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS - 1; attempt += 1) {
    await tracker.recordFailure(key);
  }
  assert.equal(await tracker.isLocked(key), false, "below the threshold stays unlocked");

  await tracker.recordFailure(key);
  assert.equal(await tracker.isLocked(key), true, "threshold locks the key");

  const rows = await prisma.authLockout.findMany({ where: { scope } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.failures, MAX_FAILED_LOGIN_ATTEMPTS);
  assert.match(rows[0]?.keyHash ?? "", /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(rows).includes("203.0.113.10"), "raw IP must not be stored");

  // A second tracker (another API instance) reads the same lockout.
  assert.equal(await new DurableLoginAttemptTracker(scope).isLocked(key), true);
  assert.equal(await tracker.isLocked("203.0.113.11:254700000002"), false);

  // The lock expires after the configured window and the counter restarts.
  assert.equal(await tracker.isLocked(key, Date.now() + LOGIN_LOCKOUT_MS + 1_000), false);
  await tracker.recordFailure(key, Date.now() + LOGIN_LOCKOUT_MS + 2_000);
  assert.equal(await tracker.isLocked(key, Date.now() + LOGIN_LOCKOUT_MS + 2_000), false);

  await tracker.clear(key);
  assert.equal(await tracker.isLocked(key), false);
  assert.equal(await prisma.authLockout.count({ where: { scope } }), 0);
});

test("a successful login clear resets the failure count", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const scope = uniqueScope("lockout-clear");
  const key = "203.0.113.20:254700000003";
  const tracker = new DurableLoginAttemptTracker(scope);

  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS - 1; attempt += 1) {
    await tracker.recordFailure(key);
  }
  await tracker.clear(key);
  await tracker.recordFailure(key);

  assert.equal(await tracker.isLocked(key), false, "a clear starts the count over");
  assert.equal((await prisma.authLockout.findFirst({ where: { scope } }))?.failures, 1);
});

test("the Prisma rate-limit store increments, decrements, resets and expires windows", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const scope = uniqueScope("ratelimit");
  const store = createPrismaRateLimitStore({ scope, cleanupIntervalMs: 60_000 });
  store.init?.({ windowMs: 5_000 } as never);

  const first = await store.increment("client-a");
  assert.equal(first.totalHits, 1);
  const second = await store.increment("client-a");
  assert.equal(second.totalHits, 2);
  assert.ok(second.resetTime instanceof Date);

  await store.decrement("client-a");
  assert.equal((await store.increment("client-a")).totalHits, 2);

  assert.equal(await store.get?.("client-b"), undefined);
  await store.decrement("client-unknown");

  const rows = await prisma.rateLimitBucket.findMany({ where: { scope } });
  assert.equal(rows.length, 1);
  assert.match(rows[0]?.keyHash ?? "", /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(rows).includes("client-a"), "raw client keys must not be stored");

  await store.resetKey("client-a");
  assert.equal((await store.increment("client-a")).totalHits, 1);

  // Expire the window; the next hit starts a fresh window at one.
  await prisma.rateLimitBucket.updateMany({ where: { scope }, data: { resetAt: new Date(Date.now() - 1_000) } });
  const afterWindow = await store.increment("client-a");
  assert.equal(afterWindow.totalHits, 1);
  assert.ok(afterWindow.resetTime!.getTime() > Date.now());

  await store.resetAll?.();
  assert.equal(await store.get?.("client-a"), undefined);
  store.shutdown?.();
});

test("the metrics endpoint fails closed when no token is configured", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  if (env.METRICS_TOKEN) return t.skip("METRICS_TOKEN is configured in this environment");
  const app = supertest(createApp());
  const response = await app.get("/api/v1/metrics");
  assert.equal(response.status, 404);
});
