import assert from "node:assert/strict";
import test from "node:test";
import { AnomalyDetector, type AnomalyAlert } from "./anomaly.js";

test("detector alerts once at the threshold and suppresses further alerts during cooldown", async () => {
  const alerts: AnomalyAlert[] = [];
  const detector = new AnomalyDetector(
    { kind: "LOGIN_SPIKE", threshold: 3, windowMs: 1000, cooldownMs: 1000 },
    (alert) => { alerts.push(alert); }
  );

  assert.equal(await detector.observe("k", 0), false);
  assert.equal(await detector.observe("k", 10), false);
  assert.equal(await detector.observe("k", 20), true, "third hit within window crosses threshold");
  assert.equal(await detector.observe("k", 30), false, "suppressed during cooldown even though still over threshold");
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0], { kind: "LOGIN_SPIKE", key: "k", count: 3 });
});
test("detector window expiry requires a fresh burst before re-alerting", async () => {
  const alerts: AnomalyAlert[] = [];
  const detector = new AnomalyDetector(
    { kind: "PAYOUT_BURST", threshold: 3, windowMs: 1000, cooldownMs: 1000 },
    (alert) => { alerts.push(alert); }
  );

  await detector.observe("sacco-1", 0);
  await detector.observe("sacco-1", 10);
  await detector.observe("sacco-1", 20); // first alert, cooldown until 1020
  assert.equal(alerts.length, 1);

  // A single late event past the window resets the count instead of re-alerting.
  assert.equal(await detector.observe("sacco-1", 2000), false);
  assert.equal(await detector.observe("sacco-1", 2010), false);
  assert.equal(await detector.observe("sacco-1", 2020), true, "a new burst past cooldown re-alerts");
  assert.equal(alerts.length, 2);
});

test("distinct keys are tracked independently", async () => {
  const alerts: AnomalyAlert[] = [];
  const detector = new AnomalyDetector(
    { kind: "LOGIN_SPIKE", threshold: 2, windowMs: 1000, cooldownMs: 1000 },
    (alert) => { alerts.push(alert); }
  );
  await detector.observe("ip-a", 0);
  await detector.observe("ip-b", 5);
  assert.equal(alerts.length, 0, "no single key has reached threshold");
  await detector.observe("ip-a", 6);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.key, "ip-a");
});
