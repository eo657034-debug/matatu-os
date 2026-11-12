import assert from "node:assert/strict";
import test from "node:test";
import { isMpesaCallbackAuthorized } from "./callbackValidation.js";

const TOKEN = "callback-shared-secret-token-value";

test("callback auth allows any request only when no token is configured", () => {
  assert.equal(isMpesaCallbackAuthorized(undefined, undefined, undefined), true);
  assert.equal(isMpesaCallbackAuthorized("", undefined, undefined), true);
});

test("callback auth accepts Bearer or x-callback-token and rejects everything else", () => {
  assert.equal(isMpesaCallbackAuthorized(TOKEN, `Bearer ${TOKEN}`, undefined), true);
  assert.equal(isMpesaCallbackAuthorized(TOKEN, "bearer  " + TOKEN, undefined), true, "case-insensitive scheme");
  assert.equal(isMpesaCallbackAuthorized(TOKEN, undefined, TOKEN), true);
  assert.equal(isMpesaCallbackAuthorized(TOKEN, "Bearer wrong", "wrong"), false);
  assert.equal(isMpesaCallbackAuthorized(TOKEN, undefined, undefined), false, "missing credentials fail closed");
  assert.equal(isMpesaCallbackAuthorized(TOKEN, "Bearer", undefined), false, "empty bearer token rejected");
});

test("callback auth accepts a secret query token because Daraja cannot send headers", () => {
  assert.equal(isMpesaCallbackAuthorized(TOKEN, undefined, undefined, TOKEN), true);
  assert.equal(isMpesaCallbackAuthorized(TOKEN, undefined, undefined, "wrong"), false);
  assert.equal(isMpesaCallbackAuthorized(TOKEN, undefined, undefined, ""), false);
  assert.equal(isMpesaCallbackAuthorized(TOKEN, undefined, undefined, ["a", "b"]), false, "repeated query params are rejected");
  assert.equal(isMpesaCallbackAuthorized(undefined, undefined, undefined, "anything"), true, "no token configured keeps local flows working");
});
