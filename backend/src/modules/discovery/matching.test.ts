import assert from "node:assert/strict";
import test from "node:test";
import { matchesJourney } from "./matching.js";

const stages = [{ name: "Nairobi CBD" }, { name: "Ruiru" }, { name: "Thika Town" }];

test("matches only journeys whose pickup precedes their destination", () => {
  assert.equal(matchesJourney(stages, "nairobi", "thika"), true);
  assert.equal(matchesJourney(stages, "thika", "nairobi"), false);
  assert.equal(matchesJourney(stages, "ruiru", "ruiru"), false);
  assert.equal(matchesJourney(stages, "unknown", "thika"), false);
});

test("supports a search with only a pickup or destination", () => {
  assert.equal(matchesJourney(stages, "ruiru"), true);
  assert.equal(matchesJourney(stages, undefined, "ruiru"), true);
});
