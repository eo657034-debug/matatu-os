/**
 * Browser-facing transport controls: security headers, origin denial, and the
 * 404 contract. The global rate limiter touches PostgreSQL, so the proof is
 * skipped when the database is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../app.js";
import { REQUEST_ID_PATTERN, isHealthProbePath, isProviderCallbackPath } from "../config/security.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";

const app = supertest(createApp());
let dbAvailable = false;

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.log("# security header tests skipped: database unavailable");
  }
});

after(async () => {
  await prisma.$disconnect();
});

test("every response carries the hardening headers and a request id", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const response = await app.get("/api/v1");

  assert.equal(response.status, 200);
  assert.equal(response.headers["x-powered-by"], undefined);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["x-frame-options"], "DENY");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.match(response.headers["content-security-policy"] ?? "", /default-src 'none'/);
  assert.match(response.headers["strict-transport-security"] ?? "", /max-age=\d+/);
  assert.match(response.headers["x-request-id"] ?? "", /^[0-9a-f-]{36}$/);
});

test("an unlisted origin is rejected before it reaches a route", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const response = await app.get("/api/v1").set("Origin", "https://attacker.example");

  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, "CORS_ORIGIN_DENIED");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
});

test("the configured web origin is allowed with credentials", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const response = await app.get("/api/v1").set("Origin", env.WEB_ORIGIN);

  assert.equal(response.status, 200);
  assert.equal(response.headers["access-control-allow-origin"], env.WEB_ORIGIN);
  assert.equal(response.headers["access-control-allow-credentials"], "true");
});

test("an unknown route returns the structured not-found error", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  const response = await app.get("/api/v1/does-not-exist");

  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, "NOT_FOUND");
  assert.ok(response.body.requestId);
});

test("Daraja callback paths are recognised in every mounted namespace", () => {
  for (const path of [
    "/api/v1/payments/mpesa",
    "/api/v1/payments/mpesa/callback",
    "/api/v1/payments/mpesa/c2b/confirmation",
    "/api/v1/payments/mpesa/b2c/result",
    "/api/v1/subscriptions/mpesa/callback",
    "/api/admin/payments/mpesa/callback",
    "/api/driver/payments/mpesa/callback"
  ]) {
    assert.equal(isProviderCallbackPath(path), true, path);
  }
  for (const path of [
    "/api/v1/payments",
    "/api/v1/saccos/demo/payments/mpesa",
    "/api/v1/subscriptions/mpesa",
    "/api/v1/health/ready"
  ]) {
    assert.equal(isProviderCallbackPath(path), false, path);
  }
});

test("health probes are exempt from the global budget", () => {
  assert.equal(isHealthProbePath("/api/v1/health/live"), true);
  assert.equal(isHealthProbePath("/api/v1/health/ready"), true);
  assert.equal(isHealthProbePath("/api/passenger/health/live"), true);
  assert.equal(isHealthProbePath("/api/v1/health/live/extra"), false);
  assert.equal(isHealthProbePath("/api/v1/health"), false);
});

test("a caller-supplied request id is echoed only when well formed", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");
  assert.equal(REQUEST_ID_PATTERN.test("trace-abc-12345678"), true);
  assert.equal(REQUEST_ID_PATTERN.test("bad id!"), false);

  const accepted = await app.get("/api/v1").set("X-Request-Id", "trace-abc-12345678");
  assert.equal(accepted.headers["x-request-id"], "trace-abc-12345678");

  const replaced = await app.get("/api/v1").set("X-Request-Id", "bad id!");
  assert.match(replaced.headers["x-request-id"] ?? "", /^[0-9a-f-]{36}$/);
});

test("payment callbacks draw on their own generous rate budget", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  // The global limiter (300 per 15 minutes) must not decide whether a
  // settlement callback is accepted; the dedicated limiter advertises 3000/min.
  for (const path of ["/api/v1/payments/mpesa/callback", "/api/admin/payments/mpesa/callback"]) {
    const response = await app.post(path).send({});
    assert.equal(response.headers["ratelimit-policy"], "3000;w=60", path);
  }
});
