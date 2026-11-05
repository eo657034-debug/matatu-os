import assert from "node:assert/strict";
import test from "node:test";
import type { OperationsRange } from "@matatu/shared-types";
import {
  aggregateOperationsAnalytics,
  alertsToCsv,
  analyticsToCsv,
  escapeCsvValue,
  nairobiDateKey,
  resolveAnalyticsRange,
  toCsv,
  type AnalyticsInput
} from "./analytics.js";

const range: OperationsRange = { from: "2026-11-01T00:00:00.000Z", to: "2026-11-04T00:00:00.000Z", timeZone: "Africa/Nairobi", days: 3 };
const now = new Date("2026-11-03T12:00:00.000Z");

const input: AnalyticsInput = {
  range,
  now,
  trips: [
    {
      id: "t1",
      status: "COMPLETED",
      routeId: "r1",
      routeName: "Nairobi to Thika",
      scheduledAt: new Date("2026-11-02T05:00:00Z"),
      startedAt: new Date("2026-11-02T05:10:00Z"),
      vehicleCapacity: 14,
      bookings: [
        { seats: 2, status: "CONFIRMED", source: "ONLINE_APP", passengerId: "p1" },
        { seats: 1, status: "CONFIRMED", source: "WALK_IN_CASH", passengerId: "p2" },
        { seats: 3, status: "HELD", source: "ONLINE_APP", passengerId: "p1" }
      ]
    },
    {
      id: "t2",
      status: "IN_TRANSIT",
      routeId: "r1",
      routeName: "Nairobi to Thika",
      scheduledAt: new Date("2026-11-03T05:00:00Z"),
      startedAt: new Date("2026-11-03T05:40:00Z"),
      vehicleCapacity: 14,
      bookings: [
        { seats: 4, status: "CONFIRMED", source: "ONLINE_APP", passengerId: "p3" },
        { seats: 2, status: "CANCELLED", source: "ONLINE_APP", passengerId: "p4" },
        { seats: 1, status: "EXPIRED", source: "ONLINE_APP", passengerId: "p5" }
      ]
    },
    {
      id: "t3",
      status: "SCHEDULED",
      routeId: "r2",
      routeName: "Nairobi to Kisumu",
      scheduledAt: new Date("2026-11-03T22:30:00Z"),
      startedAt: null,
      vehicleCapacity: 33,
      bookings: [{ seats: 10, status: "CONFIRMED", source: "ONLINE_APP", passengerId: "p6" }]
    }
  ],
  payments: [
    { tripId: "t1", amountMinor: 30000, currency: "KES", provider: "CASH" },
    { tripId: "t1", amountMinor: 5000, currency: "KES", provider: "MPESA" },
    { tripId: "t2", amountMinor: 8000, currency: "KES", provider: "MPESA" },
    { tripId: "t3", amountMinor: 20000, currency: "KES", provider: "MPESA" }
  ],
  incidents: [
    { status: "REPORTED", severity: "CRITICAL" },
    { status: "RESOLVED", severity: "HIGH" }
  ]
};

test("aggregates trip, booking, revenue, occupancy, and incident KPIs", () => {
  const analytics = aggregateOperationsAnalytics(input);
  const summary = analytics.summary;

  assert.deepEqual(summary.trips, { total: 3, scheduled: 1, active: 1, completed: 1, cancelled: 0 });
  assert.deepEqual(summary.onTimeStarts, { measured: 2, onTime: 1, percentage: 50 });
  assert.deepEqual(summary.bookings, { confirmed: 4, held: 1, cancelled: 1, expired: 1, seatsSold: 17, onlineSeats: 16, walkInSeats: 1 });
  assert.deepEqual(summary.revenue, { verifiedMinor: 63000, cashMinor: 30000, mpesaMinor: 33000, currency: "KES" });
  assert.deepEqual(summary.occupancy, { seatsOffered: 28, seatsSold: 17, percentage: 60.7 });
  assert.equal(summary.passengers.unique, 4);
  assert.deepEqual(summary.incidents, { open: 1, critical: 1 });
  assert.equal(analytics.range, range);
});

test("groups route performance and daily revenue using Nairobi dates", () => {
  const analytics = aggregateOperationsAnalytics(input);
  const thika = analytics.byRoute.find((row) => row.routeId === "r1");
  const kisumu = analytics.byRoute.find((row) => row.routeId === "r2");

  assert.ok(thika && kisumu);
  assert.equal(thika.trips, 2);
  assert.equal(thika.completed, 1);
  assert.equal(thika.seatsSold, 7);
  assert.equal(thika.revenueMinor, 43000);
  assert.equal(thika.occupancyPercentage, 25);
  assert.equal(thika.onTimePercentage, 50);
  assert.equal(thika.averageStartDelayMinutes, 25);
  assert.equal(kisumu.seatsSold, 10);
  assert.equal(kisumu.occupancyPercentage, null);
  assert.equal(kisumu.onTimePercentage, null);
  assert.equal(kisumu.averageStartDelayMinutes, null);

  assert.deepEqual(analytics.daily, [
    { date: "2026-11-02", trips: 1, completed: 1, seatsSold: 3, revenueMinor: 35000, currency: "KES" },
    { date: "2026-11-03", trips: 1, completed: 0, seatsSold: 4, revenueMinor: 8000, currency: "KES" },
    { date: "2026-11-04", trips: 1, completed: 0, seatsSold: 10, revenueMinor: 20000, currency: "KES" }
  ]);
});

test("empty data produces null rates instead of invented zeros", () => {
  const analytics = aggregateOperationsAnalytics({ range, now, trips: [], payments: [], incidents: [] });
  assert.equal(analytics.summary.occupancy.percentage, null);
  assert.equal(analytics.summary.onTimeStarts.percentage, null);
  assert.equal(analytics.summary.revenue.currency, null);
  assert.deepEqual(analytics.byRoute, []);
  assert.deepEqual(analytics.daily, []);
});

test("resolves default and explicit Nairobi analytics ranges", () => {
  const defaultRange = resolveAnalyticsRange(undefined, undefined, now);
  assert.equal(defaultRange.from.toISOString(), "2026-10-27T21:00:00.000Z");
  assert.equal(defaultRange.to.toISOString(), now.toISOString());
  assert.equal(defaultRange.range.days, 7);

  const explicit = resolveAnalyticsRange("2026-11-01", "2026-11-03", now);
  assert.equal(explicit.from.toISOString(), "2026-10-31T21:00:00.000Z");
  assert.equal(explicit.to.toISOString(), "2026-11-02T21:00:00.000Z");

  assert.throws(() => resolveAnalyticsRange("2026-01-01", "2026-11-03", now), /cannot exceed 90 days/);
  assert.throws(() => resolveAnalyticsRange("not-a-date", "2026-11-03", now), /valid dates/);
  assert.throws(() => resolveAnalyticsRange("2026-11-03", "2026-11-01", now), /after its start/);
});

test("formats CSV safely, including formula-injection prefixes and quotes", () => {
  assert.equal(escapeCsvValue("plain"), "plain");
  assert.equal(escapeCsvValue("a,b"), '"a,b"');
  assert.equal(escapeCsvValue('say "hello"'), '"say ""hello"""');
  assert.equal(escapeCsvValue("line\nbreak"), '"line\nbreak"');
  assert.equal(escapeCsvValue("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(escapeCsvValue(-5), "-5");
  assert.equal(escapeCsvValue(null), "");
  assert.equal(toCsv(["A", "B"], [["1", "2"]]), "A,B\r\n1,2\r\n");
});

test("exports summary, route, daily, and alert datasets", () => {
  const analytics = aggregateOperationsAnalytics(input);
  const summaryCsv = analyticsToCsv(analytics, "summary");
  assert.match(summaryCsv, /Trips completed,1/);
  assert.match(summaryCsv, /Verified revenue \(minor units\),63000/);

  const routesCsv = analyticsToCsv(analytics, "routes");
  assert.match(routesCsv, /Nairobi to Thika/);
  assert.match(routesCsv, /25,50,25,43000,KES/);

  const dailyCsv = analyticsToCsv(analytics, "daily");
  assert.match(dailyCsv, /2026-11-04,1,0,10,20000,KES/);

  const alertsCsv = alertsToCsv([
    {
      id: "a1",
      code: "STALE_GPS",
      severity: "WARNING",
      title: "GPS, stale",
      detail: 'Last seen "5" minutes ago',
      entityType: "TRIP",
      entityId: "t1",
      tripId: "t1",
      createdAt: "2026-11-03T12:00:00.000Z",
      actionLabel: "Open radar",
      actionTarget: "radar"
    }
  ]);
  assert.match(alertsCsv, /"GPS, stale"/);
  assert.match(alertsCsv, /"Last seen ""5"" minutes ago"/);
});

test("nairobiDateKey rolls UTC night hours into the next Kenyan day", () => {
  assert.equal(nairobiDateKey(new Date("2026-11-03T21:30:00.000Z")), "2026-11-04");
  assert.equal(nairobiDateKey(new Date("2026-11-03T20:59:00.000Z")), "2026-11-03");
});
