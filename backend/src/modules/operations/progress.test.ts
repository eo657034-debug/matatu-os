import assert from "node:assert/strict";
import test from "node:test";
import { computeTripProgress, haversineKm, type ProgressInput } from "./progress.js";

const nairobi = { latitude: -1.2921, longitude: 36.8219 };
const thika = { latitude: -1.0333, longitude: 37.0693 };
const midpoint = { latitude: (nairobi.latitude + thika.latitude) / 2, longitude: (nairobi.longitude + thika.longitude) / 2 };
const now = new Date("2026-11-03T10:00:00.000Z");
const baseInput: ProgressInput = {
  tripId: "trip-1",
  status: "IN_TRANSIT",
  scheduledAt: new Date("2026-11-03T09:30:00.000Z"),
  startedAt: new Date("2026-11-03T09:32:00.000Z"),
  stages: [
    { id: "a", name: "Nairobi CBD", sequence: 1, latitude: nairobi.latitude, longitude: nairobi.longitude },
    { id: "b", name: "Thika Town", sequence: 2, latitude: thika.latitude, longitude: thika.longitude }
  ],
  latestLocation: { ...midpoint, recordedAt: now },
  now
};

test("haversineKm measures the Nairobi to Thika corridor", () => {
  const distance = haversineKm(nairobi, thika);
  assert.ok(distance > 38 && distance < 42, `expected ~40 km, received ${distance}`);
});

test("mid-route GPS with a measured speed yields progress, next stage, and destination ETA", () => {
  const previous = {
    latitude: midpoint.latitude - (thika.latitude - nairobi.latitude) * 0.1,
    longitude: midpoint.longitude - (thika.longitude - nairobi.longitude) * 0.1,
    recordedAt: "2026-11-03T09:54:00.000Z"
  };
  const progress = computeTripProgress({ ...baseInput, previousLocation: previous });

  assert.equal(progress.basis, "GPS");
  assert.ok(progress.progressPercent !== null && progress.progressPercent > 45 && progress.progressPercent < 55, `unexpected progress ${progress.progressPercent}`);
  assert.ok(progress.speedKph !== null && progress.speedKph > 30 && progress.speedKph < 55, `unexpected speed ${progress.speedKph}`);
  assert.equal(progress.nextStage?.id, "b");
  assert.ok(progress.destinationEtaMinutes !== null && progress.destinationEtaMinutes > 20 && progress.destinationEtaMinutes < 45);
  assert.ok(progress.destinationEtaAt);
  assert.equal(progress.scheduleStatus, "ON_TIME");
  assert.equal(progress.startDelayMinutes, 2);
});

test("progress is still reported without a second point, but ETA is withheld", () => {
  const progress = computeTripProgress(baseInput);
  assert.equal(progress.basis, "GPS");
  assert.ok(progress.progressPercent !== null);
  assert.equal(progress.speedKph, null);
  assert.equal(progress.destinationEtaMinutes, null);
  assert.equal(progress.destinationEtaAt, null);
  assert.match(progress.message, /ETA needs two recent points/);
});

test("a route without stage coordinates reports why progress is unavailable", () => {
  const progress = computeTripProgress({
    ...baseInput,
    stages: [
      { id: "a", name: "Nairobi CBD", sequence: 1, latitude: null, longitude: null },
      { id: "b", name: "Thika Town", sequence: 2, latitude: null, longitude: null }
    ]
  });
  assert.equal(progress.basis, "UNAVAILABLE");
  assert.equal(progress.progressPercent, null);
  assert.match(progress.message, /coordinates/);
});

test("an in-transit trip without GPS reports is marked unavailable instead of simulated", () => {
  const progress = computeTripProgress({ ...baseInput, latestLocation: null });
  assert.equal(progress.basis, "UNAVAILABLE");
  assert.equal(progress.progressPercent, null);
  assert.match(progress.message, /no driver GPS report/);
});

test("a GPS point far from the route does not produce a fake progress percentage", () => {
  const progress = computeTripProgress({ ...baseInput, latestLocation: { latitude: 0, longitude: 0, recordedAt: now } });
  assert.equal(progress.basis, "UNAVAILABLE");
  assert.equal(progress.progressPercent, null);
  assert.match(progress.message, /too far from this route/);
});

test("completed trips report 100 percent without needing live GPS", () => {
  const progress = computeTripProgress({ ...baseInput, status: "COMPLETED", latestLocation: null });
  assert.equal(progress.progressPercent, 100);
  assert.equal(progress.remainingKm, 0);
  assert.equal(progress.basis, "TRIP_STATE");
});

test("a late start is classified from the recorded start time", () => {
  const progress = computeTripProgress({
    ...baseInput,
    startedAt: new Date("2026-11-03T10:00:00.000Z"),
    scheduledAt: new Date("2026-11-03T09:30:00.000Z")
  });
  assert.equal(progress.startDelayMinutes, 30);
  assert.equal(progress.scheduleStatus, "LATE");
});

test("upcoming stage ETAs increase toward the destination on a three-stage route", () => {
  const middle = { id: "m", name: "Ruiru", sequence: 2, latitude: -1.146, longitude: 36.96 };
  const progress = computeTripProgress({
    ...baseInput,
    stages: [
      { id: "a", name: "Nairobi CBD", sequence: 1, latitude: nairobi.latitude, longitude: nairobi.longitude },
      middle,
      { id: "b", name: "Thika Town", sequence: 4, latitude: thika.latitude, longitude: thika.longitude }
    ]
  });
  const upcoming = progress.upcomingStages;
  assert.ok(upcoming.length >= 2);
  const first = upcoming[0];
  const last = upcoming[upcoming.length - 1];
  assert.ok(first && last);
  assert.equal(first.id, "m");
  assert.equal(last.id, "b");
  assert.ok((first.distanceKm ?? 0) <= (last.distanceKm ?? 0));
});

test("a stale GPS report keeps the last known position but withholds the ETA", () => {
  const latestLocation = { ...midpoint, recordedAt: "2026-11-03T09:15:00.000Z" };
  const previousLocation = {
    latitude: midpoint.latitude - (thika.latitude - nairobi.latitude) * 0.1,
    longitude: midpoint.longitude - (thika.longitude - nairobi.longitude) * 0.1,
    recordedAt: "2026-11-03T09:10:00.000Z"
  };
  const progress = computeTripProgress({ ...baseInput, latestLocation, previousLocation });

  assert.equal(progress.basis, "GPS");
  assert.ok(progress.progressPercent !== null);
  assert.equal(progress.speedKph, null);
  assert.equal(progress.destinationEtaMinutes, null);
  assert.equal(progress.destinationEtaAt, null);
  assert.match(progress.message, /45 minutes old/);
});
