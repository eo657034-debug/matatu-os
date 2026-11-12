/**
 * Provider-level STK query mapping. Daraja is stubbed, so no request leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { queryStkStatus } from "../modules/payments/provider.js";
import type { MpesaCredentials } from "../modules/payments/tenantMpesa.js";

const credentials: MpesaCredentials = {
  environment: "sandbox",
  consumerKey: "itest-consumer-key",
  consumerSecret: "itest-consumer-secret",
  shortCode: "174379",
  shortCodeType: "PAYBILL",
  passkey: "itest-passkey"
};

const originalFetch = globalThis.fetch;

function stubQuery(body: unknown, status = 200) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/oauth/v1/generate")) {
      return new Response(JSON.stringify({ access_token: "itest-token" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/mpesa/stkpushquery/v1/query")) {
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

test("Daraja STK query results classify success, terminal failures, and live prompts", async (t) => {
  t.after(() => { globalThis.fetch = originalFetch; });

  stubQuery({ ResultCode: "0", ResultDesc: "The transaction has been completed successfully" });
  assert.equal((await queryStkStatus(credentials, "ws_CO_1")).outcome, "SUCCESS");

  stubQuery({ ResultCode: "1032", ResultDesc: "Request cancelled by user" });
  const cancelled = await queryStkStatus(credentials, "ws_CO_2");
  assert.equal(cancelled.outcome, "TERMINAL_FAILURE");
  assert.equal(cancelled.resultCode, 1032);
  assert.match(cancelled.description, /cancelled by user/i);

  stubQuery({ ResultCode: "1037", ResultDesc: "DS timeout user cannot be reached" });
  assert.equal((await queryStkStatus(credentials, "ws_CO_3")).outcome, "TERMINAL_FAILURE");

  stubQuery({ ResultCode: "4999", ResultDesc: "The transaction is still processing" });
  assert.equal((await queryStkStatus(credentials, "ws_CO_4")).outcome, "PENDING");

  stubQuery({ requestId: "x", errorCode: "500.001.1001", errorMessage: "The transaction is being processed" }, 500);
  assert.equal((await queryStkStatus(credentials, "ws_CO_5")).outcome, "PENDING");
});

test("an unrecognised or unreachable STK query is never treated as a failure", async (t) => {
  t.after(() => { globalThis.fetch = originalFetch; });

  stubQuery({ ResultCode: "8888", ResultDesc: "Unexpected provider state" });
  assert.equal((await queryStkStatus(credentials, "ws_CO_6")).outcome, "UNKNOWN");

  stubQuery({ requestId: "x", errorCode: "400.002.02", errorMessage: "Bad Request - Invalid CheckoutRequestID" }, 400);
  assert.equal((await queryStkStatus(credentials, "ws_CO_7")).outcome, "UNKNOWN");

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/oauth/v1/generate")) {
      return new Response(JSON.stringify({ access_token: "itest-token" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("network down");
  }) as typeof fetch;
  const unreachable = await queryStkStatus(credentials, "ws_CO_8");
  assert.equal(unreachable.outcome, "UNKNOWN");
  assert.match(unreachable.description, /network down/);
});
