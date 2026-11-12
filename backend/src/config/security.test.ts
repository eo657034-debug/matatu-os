import assert from "node:assert/strict";
import test from "node:test";
import { logRedaction, safeRequestSerializer, securityHeaders } from "./security.js";

test("security headers deny scripts, objects, framing and external asset loads", () => {
  const helmet = securityHeaders as {
    contentSecurityPolicy: { directives: Record<string, unknown> };
    frameguard: { action: string };
    crossOriginResourcePolicy: { policy: string };
    referrerPolicy: { policy: string };
  };
  const directives = helmet.contentSecurityPolicy.directives;
  assert.deepEqual(directives.defaultSrc, ["'none'"]);
  assert.deepEqual(directives.scriptSrc, ["'none'"]);
  assert.deepEqual(directives.objectSrc, ["'none'"]);
  assert.deepEqual(directives.baseUri, ["'none'"]);
  assert.deepEqual(directives.frameAncestors, ["'none'"]);
  assert.deepEqual(directives.connectSrc, ["'self'"]);
  assert.equal(helmet.frameguard.action, "deny");
  assert.equal(helmet.referrerPolicy.policy, "no-referrer");
  // Cross-origin API reads by the four apps must not be blocked by CORP.
  assert.equal(helmet.crossOriginResourcePolicy.policy, "cross-origin");
});

test("log redaction censors credentials and callback secrets, never the key", () => {
  for (const path of [
    "req.headers.authorization",
    "req.headers.cookie",
    "req.body.refreshToken",
    "req.body.password",
    "req.body.passkey",
    "req.body.securityCredential"
  ]) {
    assert.ok(logRedaction.paths.includes(path), `expected redaction path ${path}`);
  }
  assert.equal(logRedaction.censor, "[redacted]");
});

test("request logging keeps the path but never the callback token in the query", () => {
  const serialized = safeRequestSerializer({
    id: "req-1",
    method: "POST",
    originalUrl: "/api/v1/payments/mpesa/callback?saccoId=abc&token=callback-secret",
    headers: { authorization: "Bearer access-secret" },
    socket: { remoteAddress: "127.0.0.1", remotePort: 1234 }
  } as never);
  assert.equal(serialized.url, "/api/v1/payments/mpesa/callback");
  const line = JSON.stringify(serialized);
  assert.ok(!line.includes("callback-secret"), "query token must not be logged");
  assert.ok(!line.includes("saccoId"), "raw query must not be logged");
});
