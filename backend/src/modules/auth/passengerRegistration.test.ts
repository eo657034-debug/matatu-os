import assert from "node:assert/strict";
import test from "node:test";
import { createPassengerSignupCodeMac, isPassengerSignupCodeValid } from "./passengerRegistration.js";

test("passenger signup codes are bound to the challenge and phone", () => {
  const challengeId = "test-challenge-id";
  const phoneHash = "test-phone-hash";
  const code = "123456";
  const mac = createPassengerSignupCodeMac(challengeId, phoneHash, code);

  assert.equal(isPassengerSignupCodeValid(challengeId, phoneHash, code, mac), true);
  assert.equal(isPassengerSignupCodeValid(challengeId, phoneHash, "123457", mac), false);
  assert.equal(isPassengerSignupCodeValid(challengeId, "another-phone", code, mac), false);
  assert.equal(isPassengerSignupCodeValid("another-challenge", phoneHash, code, mac), false);
});
