import assert from "node:assert/strict";
import test from "node:test";
import { isC2bConfirmationValid, isMpesaCallbackAuthorized, isStkCallbackAmountValid } from "./callbackValidation.js";

test("M-Pesa callback token accepts the configured bearer or callback header only", () => {
  assert.equal(isMpesaCallbackAuthorized("secret", "Bearer secret", undefined), true);
  assert.equal(isMpesaCallbackAuthorized("secret", undefined, "secret"), true);
  assert.equal(isMpesaCallbackAuthorized("secret", "Bearer wrong", undefined), false);
  assert.equal(isMpesaCallbackAuthorized("secret", undefined, undefined), false);
  assert.equal(isMpesaCallbackAuthorized(undefined, undefined, undefined), true);
});

test("C2B confirmation requires exact booking amount, configured shortcode, and a live hold", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");
  const valid = {
    expectedAmountMinor: 12500,
    receivedAmountKes: 125,
    expectedShortCode: "123456",
    receivedShortCode: "123456",
    bookingStatus: "HELD",
    holdExpiresAt: new Date(now.getTime() + 60_000),
    now
  };

  assert.equal(isC2bConfirmationValid(valid), true);
  assert.equal(isC2bConfirmationValid({ ...valid, receivedAmountKes: 124 }), false);
  assert.equal(isC2bConfirmationValid({ ...valid, receivedShortCode: "654321" }), false);
  assert.equal(isC2bConfirmationValid({ ...valid, receivedShortCode: undefined }), false);
  assert.equal(isC2bConfirmationValid({ ...valid, bookingStatus: "CONFIRMED" }), false);
  assert.equal(isC2bConfirmationValid({ ...valid, holdExpiresAt: now }), false);
  assert.equal(isC2bConfirmationValid({ ...valid, expectedAmountMinor: null }), false);
});

test("STK success requires the expected whole-shilling amount and a receipt", () => {
  assert.equal(isStkCallbackAmountValid(12500, 125, "QAB123"), true);
  assert.equal(isStkCallbackAmountValid(12501, 126, "QAB123"), true);
  assert.equal(isStkCallbackAmountValid(12500, 124, "QAB123"), false);
  assert.equal(isStkCallbackAmountValid(12500, 125, undefined), false);
  assert.equal(isStkCallbackAmountValid(0, 0, "QAB123"), false);
});
