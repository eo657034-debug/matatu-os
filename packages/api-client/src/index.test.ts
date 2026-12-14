import assert from "node:assert/strict";
import test from "node:test";
import { explainError } from "./friendly.js";
import { ApiClientError, MatatuApiClient, resumeSession, sessionToken, startSession } from "./index.js";

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function installLocalStorage() {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); }
    }
  });
  return {
    values,
    restore() {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  };
}

test("refreshes and persists a browser session after an access-token rejection", async () => {
  const storage = installLocalStorage();
  try {
    const authorization: Array<string | null> = [];
    let protectedCalls = 0;
    const client = new MatatuApiClient({
      baseUrl: "http://api.test",
      retries: 0,
      fetcher: async (input, init) => {
        const path = new URL(String(input)).pathname;
        authorization.push(new Headers(init?.headers).get("authorization"));
        if (path === "/api/v1/auth/refresh") {
          return json({ data: { accessToken: "access-2", refreshToken: "refresh-2", expiresAt: "2030-01-01T00:00:00.000Z" } });
        }
        protectedCalls += 1;
        if (protectedCalls === 1) return json({ error: { code: "AUTH_INVALID" } }, 401);
        return json({ data: { id: "p1", displayName: "Passenger", role: "PASSENGER", memberships: [] } });
      }
    });

    startSession(client, "matatu_session", {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: "2029-01-01T00:00:00.000Z",
      user: { id: "p1", displayName: "Passenger", role: "PASSENGER" }
    });

    await client.me();

    assert.deepEqual(authorization, ["Bearer access-1", "Bearer access-1", "Bearer access-2"]);
    assert.equal(sessionToken("matatu_session"), "access-2");
    assert.equal(JSON.parse(storage.values.get("matatu_session") ?? "{}").refreshToken, "refresh-2");
  } finally {
    storage.restore();
  }
});

test("restores refresh-aware sessions after a reload", async () => {
  const storage = installLocalStorage();
  try {
    const seed = new MatatuApiClient({ baseUrl: "http://api.test", fetcher: async () => json({ data: {} }) });
    startSession(seed, "matatu_session", {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: "2029-01-01T00:00:00.000Z",
      user: { id: "p1", displayName: "Passenger", role: "PASSENGER" }
    });

    const authorization: Array<string | null> = [];
    let protectedCalls = 0;
    const reloaded = new MatatuApiClient({
      baseUrl: "http://api.test",
      retries: 0,
      fetcher: async (input, init) => {
        const path = new URL(String(input)).pathname;
        authorization.push(new Headers(init?.headers).get("authorization"));
        if (path === "/api/v1/auth/refresh") {
          return json({ data: { accessToken: "access-2", refreshToken: "refresh-2", expiresAt: "2030-01-01T00:00:00.000Z" } });
        }
        protectedCalls += 1;
        if (protectedCalls === 1) return json({ error: { code: "AUTH_INVALID" } }, 401);
        return json({ data: { id: "p1", displayName: "Passenger", role: "PASSENGER", memberships: [] } });
      }
    });

    assert.ok(resumeSession(reloaded, "matatu_session"));
    await reloaded.me();

    assert.deepEqual(authorization, ["Bearer access-1", "Bearer access-1", "Bearer access-2"]);
    assert.equal(sessionToken("matatu_session"), "access-2");
  } finally {
    storage.restore();
  }
});

test("uses passenger OTP challenge and completion routes", async () => {
  const requests: Array<{ path: string; body: unknown }> = [];
  const client = new MatatuApiClient({
    baseUrl: "http://api.test",
    fetcher: async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push({ path, body: JSON.parse(String(init?.body)) });
      return json({ data: requests.length === 1
        ? { challengeToken: "a".repeat(32), expiresAt: "2030-01-01T00:00:00.000Z" }
        : { accessToken: "access", refreshToken: "refresh", expiresAt: "2030-01-01T00:00:00.000Z", user: { id: "p1", displayName: "Passenger", role: "PASSENGER" } } });
    }
  });

  await client.requestPassengerRegistrationCode("+254700000000");
  await client.registerPassenger({
    displayName: "Passenger",
    phone: "+254700000000",
    password: "passenger-password",
    challengeToken: "a".repeat(32),
    code: "123456"
  });

  assert.deepEqual(requests, [
    { path: "/api/v1/auth/passenger/register/code", body: { phone: "+254700000000" } },
    { path: "/api/v1/auth/passenger/register", body: {
      displayName: "Passenger",
      phone: "+254700000000",
      password: "passenger-password",
      challengeToken: "a".repeat(32),
      code: "123456"
    } }
  ]);
});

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
