import assert from "node:assert/strict";
import test from "node:test";
import { issueBoardingToken, verifyBoardingToken } from "./boardingPass.js";

const payload = { bookingId: "booking-1", tripId: "trip-1", issuedAtSeconds: 1_800_000_000 };

test("a signed boarding token round-trips", () => {
  const token = issueBoardingToken(payload);
  assert.deepEqual(verifyBoardingToken(token), payload);
});

test("tampering with the booking, trip, or issue time is rejected", () => {
  const token = issueBoardingToken(payload);
  const parts = token.split(".");
  const tamperedBooking = [...parts];
  tamperedBooking[1] = "booking-2";
  assert.equal(verifyBoardingToken(tamperedBooking.join(".")), null);

  const tamperedTrip = [...parts];
  tamperedTrip[2] = "trip-2";
  assert.equal(verifyBoardingToken(tamperedTrip.join(".")), null);

  const tamperedIssuedAt = [...parts];
  tamperedIssuedAt[3] = "1800000001";
  assert.equal(verifyBoardingToken(tamperedIssuedAt.join(".")), null);
});

test("malformed and oversized tokens are rejected", () => {
  assert.equal(verifyBoardingToken(""), null);
  assert.equal(verifyBoardingToken("matatu1.booking-1"), null);
  assert.equal(verifyBoardingToken(`${"a".repeat(600)}`), null);
  assert.equal(verifyBoardingToken("matatu1.booking-1.trip-1.not-a-number.signature"), null);
});
