import assert from "node:assert/strict";
import test from "node:test";
import { explainError } from "./friendly.js";
import { ApiClientError, MatatuApiClient } from "./index.js";

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

test("retries safe requests on transient server errors", async () => {
  let calls = 0;
  const client = new MatatuApiClient({
    baseUrl: "http://api.test",
    retryDelayMs: 1,
    fetcher: async () => {
      calls += 1;
      return calls < 3 ? json({ error: { code: "UNAVAILABLE", message: "Temporarily unavailable" } }, 503) : json({ data: { status: "ok" } });
    }
  });

  assert.deepEqual(await client.health(), { status: "ok" });
  assert.equal(calls, 3);
});

test("does not retry mutations and surfaces the request id", async () => {
  let calls = 0;
  const client = new MatatuApiClient({
    baseUrl: "http://api.test",
    retryDelayMs: 1,
    fetcher: async () => {
      calls += 1;
      return json({ error: { code: "UNAVAILABLE", message: "Provider down" } }, 503, { "x-request-id": "req-42" });
    }
  });

  await assert.rejects(client.login("+254700000000", "secret"), (error: unknown) => {
    assert.ok(error instanceof ApiClientError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "UNAVAILABLE");
    assert.equal(error.message, "Provider down");
    assert.equal(error.requestId, "req-42");
    assert.equal(error.retryable, true);
    return true;
  });
  assert.equal(calls, 1);
});

test("uses the rate-limit message when the server returns a string error", async () => {
  const client = new MatatuApiClient({
    baseUrl: "http://api.test",
    fetcher: async () => json({ error: "Too many login attempts. Please wait before retrying." }, 429)
  });

  await assert.rejects(client.login("+254700000000", "secret"), (error: unknown) => {
    assert.ok(error instanceof ApiClientError);
    assert.equal(error.message, "Too many login attempts. Please wait before retrying.");
    assert.equal(error.retryable, true);
    return true;
  });
});

test("explains payment and sign-in failures in plain language", () => {
  const mpesa = new ApiClientError(503, "MPESA_NOT_CONFIGURED", "M-Pesa is not configured for this deployment");
  assert.match(explainError(mpesa, "fallback"), /pay the conductor in cash/);
  const auth = new ApiClientError(401, "AUTH_INVALID", "Invalid phone number or password");
  assert.match(explainError(auth, "fallback"), /0712 345 678/);
  assert.equal(explainError(new Error("The stage list failed to load"), "fallback"), "The stage list failed to load");
  assert.equal(explainError("nope", "Try again in a moment."), "Try again in a moment.");
});

test("reports a timeout as a retryable network failure", async () => {
  const client = new MatatuApiClient({
    baseUrl: "http://api.test",
    timeoutMs: 10,
    retries: 0,
    fetcher: (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    })
  });

  await assert.rejects(client.health(), (error: unknown) => {
    assert.ok(error instanceof ApiClientError);
    assert.equal(error.status, 0);
    assert.equal(error.code, "REQUEST_TIMEOUT");
    assert.equal(error.retryable, true);
    return true;
  });
});
