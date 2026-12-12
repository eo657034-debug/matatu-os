import assert from "node:assert/strict";
import test from "node:test";
import {
  createAdminSignupCodeMac,
  createAdminSignupRequestFingerprint,
  isAdminSignupCodeValid
} from "./adminRegistration.js";

test("admin signup verification codes are bound to their request challenge", () => {
  const challengeId = "test-admin-challenge";
  const fingerprint = "test-request-fingerprint";
  const code = "654321";
  const mac = createAdminSignupCodeMac(challengeId, fingerprint, code);
  const request = createAdminSignupRequestFingerprint("phone-hash", "Admin Name", "SACCO", "REG-1");

  assert.equal(isAdminSignupCodeValid(challengeId, fingerprint, code, mac), true);
  assert.equal(isAdminSignupCodeValid(challengeId, fingerprint, "654322", mac), false);
  assert.equal(isAdminSignupCodeValid(challengeId, "another-request", code, mac), false);
  assert.equal(isAdminSignupCodeValid("another-challenge", fingerprint, code, mac), false);
  assert.notEqual(createAdminSignupRequestFingerprint("phone-hash", "Admin Name", "SACCO", "REG-2"), request);
  assert.notEqual(createAdminSignupRequestFingerprint("phone-hash", "Admin Name", "Different SACCO", "REG-1"), request);
});
