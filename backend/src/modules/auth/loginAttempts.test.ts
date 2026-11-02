import assert from "node:assert/strict";
import test from "node:test";
import { LOGIN_LOCKOUT_MS, LoginAttemptTracker, MAX_FAILED_LOGIN_ATTEMPTS } from "./loginAttempts.js";

test("login attempts lock after the configured threshold and unlock after 15 minutes", () => {
  const tracker = new LoginAttemptTracker();
  const key = "127.0.0.1:254700000000";
  const startedAt = 1_000_000;

  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS; attempt += 1) {
    tracker.recordFailure(key, startedAt + attempt);
  }

  assert.equal(tracker.isLocked(key, startedAt + MAX_FAILED_LOGIN_ATTEMPTS), true);
  assert.equal(tracker.isLocked(key, startedAt + MAX_FAILED_LOGIN_ATTEMPTS - 2 + LOGIN_LOCKOUT_MS), true);
  assert.equal(tracker.isLocked(key, startedAt + MAX_FAILED_LOGIN_ATTEMPTS + LOGIN_LOCKOUT_MS), false);
  tracker.recordFailure(key, startedAt + MAX_FAILED_LOGIN_ATTEMPTS + LOGIN_LOCKOUT_MS);
  assert.equal(tracker.isLocked(key, startedAt + MAX_FAILED_LOGIN_ATTEMPTS + LOGIN_LOCKOUT_MS), false);
});

test("successful login clears the failed-attempt lockout state", () => {
  const tracker = new LoginAttemptTracker();
  const key = "127.0.0.1:254700000000";

  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS; attempt += 1) {
    tracker.recordFailure(key, attempt);
  }
  assert.equal(tracker.isLocked(key, MAX_FAILED_LOGIN_ATTEMPTS), true);

  tracker.clear(key);

  assert.equal(tracker.isLocked(key, MAX_FAILED_LOGIN_ATTEMPTS), false);
});
