import assert from "node:assert/strict";
import test from "node:test";
import { calculateRefund } from "./refunds.js";

const now = new Date("2026-11-03T08:00:00.000Z");
const fareAmountMinor = 15_000;

test("full refund when cancelled at least an hour before departure", () => {
  const decision = calculateRefund({ fareAmountMinor, scheduledAt: new Date("2026-11-03T09:00:00.000Z"), tripStatus: "SCHEDULED", now });
  assert.equal(decision.policy, "FULL");
  assert.equal(decision.amountMinor, fareAmountMinor);
});

test("half refund within the final hour before departure", () => {
  const decision = calculateRefund({ fareAmountMinor, scheduledAt: new Date("2026-11-03T08:30:00.000Z"), tripStatus: "BOARDING", now });
  assert.equal(decision.policy, "HALF");
  assert.equal(decision.amountMinor, 7_500);
});

test("no refund after departure or once the trip is complete", () => {
  assert.equal(calculateRefund({ fareAmountMinor, scheduledAt: new Date("2026-11-03T07:59:00.000Z"), tripStatus: "SCHEDULED", now }).policy, "NONE");
  assert.equal(calculateRefund({ fareAmountMinor, scheduledAt: new Date("2026-11-03T07:00:00.000Z"), tripStatus: "IN_TRANSIT", now }).policy, "NONE");
  assert.equal(calculateRefund({ fareAmountMinor, scheduledAt: new Date("2026-11-02T07:00:00.000Z"), tripStatus: "COMPLETED", now }).policy, "NONE");
});

test("an operator-cancelled trip refunds in full", () => {
  const decision = calculateRefund({ fareAmountMinor, scheduledAt: new Date("2026-11-03T07:00:00.000Z"), tripStatus: "CANCELLED", now });
  assert.equal(decision.policy, "FULL");
  assert.equal(decision.amountMinor, fareAmountMinor);
});

test("a booking without a paid fare has nothing to refund", () => {
  const decision = calculateRefund({ fareAmountMinor: null, scheduledAt: new Date("2026-11-03T09:00:00.000Z"), tripStatus: "SCHEDULED", now });
  assert.equal(decision.policy, "NONE");
  assert.equal(decision.amountMinor, 0);
});
