import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FLEET_PEAK_WINDOW_DAYS,
  SUBSCRIPTION_TERM_DAYS,
  SUBSCRIPTION_TIERS,
  subscriptionPriceMinor,
  subscriptionTermEnd
} from "../modules/billing/pricing.js";

test("premium pricing matches the published band boundaries", () => {
  for (const count of [1, 2, 5, 24]) {
    assert.equal(subscriptionPriceMinor(count), 1_000_000, `${count} vehicles pays the KES 10,000 band`);
  }
  for (const count of [25, 26, 49]) {
    assert.equal(subscriptionPriceMinor(count), 1_500_000, `${count} vehicles pays the KES 15,000 band`);
  }
  for (const count of [50, 51, 500]) {
    assert.equal(subscriptionPriceMinor(count), 3_000_000, `${count} vehicles pays the KES 30,000 band`);
  }
});

test("an empty or broken fleet still pays the KES 10,000 minimum", () => {
  assert.equal(subscriptionPriceMinor(0), 1_000_000);
  assert.equal(subscriptionPriceMinor(-4), 1_000_000);
  assert.equal(subscriptionPriceMinor(Number.NaN), 1_000_000);
  assert.equal(subscriptionPriceMinor(12.9), 1_000_000);
  assert.equal(subscriptionPriceMinor(25.9), 1_500_000, "fractional live counts round down into the lower band");
});

test("the tier table is contiguous and priced in ascending order", () => {
  assert.equal(SUBSCRIPTION_TIERS.length, 3);
  for (const [index, tier] of SUBSCRIPTION_TIERS.entries()) {
    if (index > 0) {
      const previous = SUBSCRIPTION_TIERS[index - 1]!;
      assert.equal(tier.minVehicles, (previous.maxVehicles ?? 0) + 1, "bands must not overlap or leave gaps");
      assert.ok(tier.amountMinor > previous.amountMinor, "higher bands must cost more");
    }
  }
  assert.equal(SUBSCRIPTION_TIERS.at(-1)?.maxVehicles, null, "the top band is open ended");
});

test("a term runs the full subscription period from its start", () => {
  const start = new Date("2026-11-01T09:00:00.000Z");
  assert.equal(subscriptionTermEnd(start).toISOString(), "2026-12-01T09:00:00.000Z");
  assert.equal(SUBSCRIPTION_TERM_DAYS, 30);
  assert.equal(FLEET_PEAK_WINDOW_DAYS, 30);
});
