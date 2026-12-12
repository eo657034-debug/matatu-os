import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const backendRoot = fileURLToPath(new URL("../../", import.meta.url));
const validKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// Production never reads the developer's `.env`; the child takes everything
// from this environment. Strip platform credentials and proxy settings so a
// local M-Pesa set or TRUST_PROXY in the parent process cannot decide a
// production-config assertion.
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined && !key.startsWith("MPESA_") && key !== "TRUST_PROXY" && key !== "HOST"
  )
) as Record<string, string>;

/** Returns the child process; an override of `null` removes that variable. */
function loadProductionConfig(overrides: Record<string, string | null> = {}) {
  const childEnv: Record<string, string> = {
    ...inherited,
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://ci:ci@127.0.0.1:5432/matatu_os_test?schema=public",
    JWT_SECRET: "integration-only-production-secret-0123456789",
    FIELD_ENCRYPTION_KEY: validKey,
    CREATOR_OWNER_PHONE: "254700000001",
    WEB_ORIGIN: "https://admin.example.com",
    ADDITIONAL_WEB_ORIGINS: "https://creator.example.com",
    PUBLIC_API_BASE_URL: "https://api.example.com",
    MPESA_CONSUMER_KEY: "",
    MPESA_CONSUMER_SECRET: "",
    MPESA_SHORT_CODE: "",
    MPESA_PASSKEY: "",
    MPESA_CALLBACK_URL: "",
    MPESA_CALLBACK_TOKEN: "",
    MPESA_INITIATOR_NAME: "",
    MPESA_SECURITY_CREDENTIAL: "",
    MPESA_B2C_RESULT_URL: "",
    MPESA_B2C_QUEUE_TIMEOUT_URL: "",
    PAYOUT_MODE: "disabled",
    MFA_REQUIRED_ROLES: "CREATOR,SACCO_ADMIN",
    MPESA_ENVIRONMENT: "production",
    TRUST_PROXY: "true"
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete childEnv[key];
    else childEnv[key] = value;
  }

  return spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "const { env } = await import('./src/config/env.ts'); console.log(JSON.stringify({ bindHost: env.BIND_HOST, trustProxy: env.TRUST_PROXY }))"
    ],
    { cwd: backendRoot, encoding: "utf8", env: childEnv }
  );
}

test("production config accepts a 32-byte hex encryption key, binds loopback and trusts one hop", () => {
  const result = loadProductionConfig();
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { bindHost: "127.0.0.1", trustProxy: 1 });
});

test("production config rejects an encryption key that is not 64 hex characters", () => {
  const result = loadProductionConfig({ FIELD_ENCRYPTION_KEY: "not-a-hex-key-with-more-than-thirty-two-characters" });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /FIELD_ENCRYPTION_KEY/);
});

test("production config requires the Creator owner phone allowlist", () => {
  const result = loadProductionConfig({ CREATOR_OWNER_PHONE: null });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CREATOR_OWNER_PHONE must be set in production/);
});

test("production config refuses to guess the proxy topology", () => {
  const result = loadProductionConfig({ TRUST_PROXY: null });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TRUST_PROXY must be set explicitly/);
});

test("a hop count is accepted instead of bare trust for stacked proxies", () => {
  const result = loadProductionConfig({ TRUST_PROXY: "2" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout.trim()).trustProxy, 2);
});

test("an unrecognised TRUST_PROXY value fails startup", () => {
  const result = loadProductionConfig({ TRUST_PROXY: "yes" });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TRUST_PROXY must be true, false, or a positive hop count/);
});

test("an explicit HOST overrides the loopback default", () => {
  const result = loadProductionConfig({ HOST: "0.0.0.0" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout.trim()).bindHost, "0.0.0.0");
});
