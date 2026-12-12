import assert from "node:assert/strict";
import test from "node:test";
import { isGpsBatchSampleAcceptable, isLocationFresh, LOCATION_FRESHNESS_MS } from "./freshness.js";

test("GPS freshness excludes future timestamps and expires after 90 seconds", () => {
  const now = 1_000_000;

  assert.equal(isLocationFresh(new Date(now), now), true);
  assert.equal(isLocationFresh(new Date(now - LOCATION_FRESHNESS_MS), now), true);
  assert.equal(isLocationFresh(new Date(now - LOCATION_FRESHNESS_MS - 1), now), false);
  assert.equal(isLocationFresh(new Date(now + 1), now), false);
});

test("GPS batch accepts only present/chronological samples", () => {
  const now = 1_000_000;
  const latest = new Date(now - 10_000);

  assert.equal(isGpsBatchSampleAcceptable(new Date(now - 5_000), latest, now), true);
  assert.equal(isGpsBatchSampleAcceptable(new Date(now - 10_000), latest, now), true);
  assert.equal(isGpsBatchSampleAcceptable(new Date(now - 20_000), latest, now), false);
  assert.equal(isGpsBatchSampleAcceptable(new Date(now + 301_000), latest, now), false);
});
