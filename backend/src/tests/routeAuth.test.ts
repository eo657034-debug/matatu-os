/**
 * Machine-checked authorization proof over the route source code.
 *
 * Every route registered by a module router must include the `authenticate`
 * middleware unless it appears in the explicit public allowlist below. Each
 * allowlisted route carries its own control (rate limiter, per-tenant callback
 * token, bearer metrics token) and the test asserts that control is present.
 * A new route added without authentication fails this test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const modulesRoot = fileURLToPath(new URL("../modules", import.meta.url));

function collectRouteFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectRouteFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(fullPath);
  }
  return files;
}

type Registration = { file: string; method: string; path: string; segment: string };

function registrationsIn(file: string): Registration[] {
  const source = readFileSync(file, "utf8");
  const pattern = /\b[A-Za-z_$][\w$]*Router\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;
  const matches = [...source.matchAll(pattern)];
  return matches.map((match, index) => {
    const start = match.index ?? 0;
    const end = matches[index + 1]?.index ?? source.length;
    return {
      file: relative(modulesRoot, file).replace(/\\/g, "/"),
      method: (match[1] ?? "").toUpperCase(),
      path: match[2] ?? "",
      segment: source.slice(start, end)
    };
  });
}

const allowlist: Record<string, { reason: string; requires: string[] }> = {
  "auth/routes.ts:POST:/register": { reason: "public passenger signup; rate-limited, phone-bound and password-hashed", requires: ["passengerRegistrationLimiter", "normalizeStaffPhone", "blindIndexPhone", "hashPassword", "AUTH_PASSENGER_REGISTERED"] },
  "auth/routes.ts:POST:/login": { reason: "public sign-in; rate-limited and audited", requires: ["failedLoginAttempts", "observeLoginFailure"] },
  "auth/routes.ts:POST:/refresh": { reason: "public token refresh; refresh token is the credential and is rate-limited", requires: ["refreshToken"] },
  "auth/invites.ts:POST:/preview": { reason: "staff invite preview; a single-use code is sent in the request body and rate-limited", requires: ["inviteLimiter", "tokenHash"] },
  "auth/invites.ts:POST:/accept": { reason: "staff invite acceptance; token plus password are the credentials", requires: ["inviteLimiter", "tokenHash"] },
  "auth/adminAccess.ts:POST:/requests": { reason: "public Admin application; rate-limited, account-bound and status code is hashed", requires: ["accessRequestLimiter", "hashSessionToken", "hashPassword", "recordAudit"] },
  "auth/adminAccess.ts:POST:/status": { reason: "private applicant status lookup; high-entropy code is hashed and rate-limited", requires: ["statusLimiter", "hashSessionToken"] },
  "auth/adminAccess.ts:POST:/password-reset/request": { reason: "generic public password recovery request; rate-limited and reset code is SMS-only", requires: ["passwordResetLimiter", "passwordResetRequestHandler"] },
  "auth/adminAccess.ts:POST:/password-reset/confirm": { reason: "single-use password recovery code and new password are validated; rate-limited", requires: ["passwordResetLimiter", "passwordResetConfirmHandler"] },
  "health/routes.ts:GET:/live": { reason: "liveness probe; returns no tenant data", requires: [] },
  "health/routes.ts:GET:/ready": { reason: "readiness probe; returns service status only", requires: [] },
  "metrics/routes.ts:GET:/": { reason: "Prometheus scrape; fails closed without METRICS_TOKEN and compares in constant time", requires: ["env.METRICS_TOKEN", "tokenMatches"] },
  "payments/routes.ts:POST:/callback": { reason: "Daraja STK callback; authenticated by the per-SACCO callback token", requires: ["requireMpesaCallbackAuthorization"] },
  "payments/routes.ts:POST:/b2c/result": { reason: "Daraja B2C result callback; authenticated by the callback token", requires: ["requireMpesaCallbackAuthorization"] },
  "payments/routes.ts:POST:/b2c/timeout": { reason: "Daraja B2C timeout callback; authenticated by the callback token", requires: ["requireMpesaCallbackAuthorization"] },
  "payments/routes.ts:POST:/c2b/validation": { reason: "Daraja C2B validation callback; authenticated by the per-SACCO callback token", requires: ["requireMpesaCallbackAuthorization"] },
  "payments/routes.ts:POST:/c2b/confirmation": { reason: "Daraja C2B confirmation callback; authenticated by the per-SACCO callback token", requires: ["requireMpesaCallbackAuthorization"] },
  "billing/routes.ts:POST:/mpesa/callback": { reason: "Daraja subscription STK callback; authenticated by the platform subscription callback token", requires: ["requireSubscriptionCallbackToken"] }
};

const authAliases = new Map<string, Set<string>>();
function authenticatedAliases(file: string): Set<string> {
  const cached = authAliases.get(file);
  if (cached) return cached;
  const source = readFileSync(file, "utf8");
  const aliases = new Set<string>();
  for (const match of source.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*\[([^\]]*)\]/g)) {
    if (/\bauthenticate\b/.test(match[2] ?? "")) aliases.add(match[1] ?? "");
  }
  authAliases.set(file, aliases);
  return aliases;
}

test("every API route requires authentication unless an allowlisted public control applies", () => {
  const files = collectRouteFiles(modulesRoot);
  const registrations = files.flatMap(registrationsIn);
  assert.ok(registrations.length >= 80, `expected a substantial route inventory, found ${registrations.length}`);

  const seen = new Set<string>();
  for (const route of registrations) {
    const key = `${route.file}:${route.method}:${route.path}`;
    assert.ok(!seen.has(key), `duplicate route registration ${key}`);
    seen.add(key);
  }

  const failures: string[] = [];
  for (const route of registrations) {
    const key = `${route.file}:${route.method}:${route.path}`;
    const publicRoute = allowlist[key];
    if (publicRoute) {
      for (const requirement of publicRoute.requires) {
        if (!route.segment.includes(requirement)) failures.push(`${key} is allowlisted but no longer contains ${requirement}`);
      }
      continue;
    }
    const aliases = [...authenticatedAliases(join(modulesRoot, route.file))].map((alias) => `...${alias}`);
    const hasAuth = /\bauthenticate\b/.test(route.segment) || aliases.some((alias) => route.segment.includes(alias));
    if (!hasAuth) failures.push(`${key} does not require authenticate`);
  }

  for (const key of Object.keys(allowlist)) {
    if (!seen.has(key)) failures.push(`${key} is allowlisted but no longer registered`);
  }

  assert.deepEqual(failures, []);
});

test("public entry points are rate-limited or token-checked where they cannot use a user session", () => {
  const appSource = readFileSync(fileURLToPath(new URL("../app.ts", import.meta.url)), "utf8");
  for (const mount of [
    '/api/v1/auth/login", loginLimiter',
    '/api/v1/auth/refresh", refreshLimiter',
    '/api/v1/me", privacyLimiter',
    '/api/v1/saccos/:saccoId/trips/:tripId/bookings", bookingLimiter',
    '/payments", paymentLimiter'
  ]) {
    assert.ok(appSource.includes(mount), `app.ts must mount ${mount}`);
  }

  const callbackSource = readFileSync(join(modulesRoot, "payments/routes.ts"), "utf8");
  assert.ok(callbackSource.includes("requireMpesaCallbackAuthorization") || callbackSource.includes("authorizeSaccoCallback"), "callbacks must authenticate the provider token");
  const billingSource = readFileSync(join(modulesRoot, "billing/routes.ts"), "utf8");
  assert.ok(billingSource.includes("requireSubscriptionCallbackToken"), "subscription callbacks must authenticate the platform token");
  const metricsSource = readFileSync(join(modulesRoot, "metrics/routes.ts"), "utf8");
  assert.ok(metricsSource.includes("if (!expected)") && metricsSource.includes("404"), "metrics must fail closed without a token");
});

test("Creator Admin application decisions require staff-management step-up", () => {
  const source = readFileSync(join(modulesRoot, "auth/adminAccess.ts"), "utf8");
  for (const route of [
    'post("/requests/:requestId/approve"',
    'post("/requests/:requestId/reject"',
    'post("/requests/:requestId/invitation/reissue"',
    'post("/requests/:requestId/invitation/revoke"'
  ]) {
    const start = source.indexOf(`adminAccessRouter.${route}`);
    assert.notEqual(start, -1, `expected Creator review route ${route}`);
    const end = source.indexOf("\n", start);
    assert.match(source.slice(start, end), /requireRoles\("CREATOR"\).*requireStepUp\("staff\.manage"\)/, `${route} must require Creator role and a single-use staff.manage grant`);
  }
});
