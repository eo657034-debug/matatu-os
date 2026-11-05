import assert from "node:assert/strict";
import test from "node:test";
import { deriveOperationsAlerts, type AlertSnapshot } from "./alerts.js";

const now = new Date("2026-11-03T12:00:00.000Z");

function snapshot(overrides: Partial<AlertSnapshot> = {}): AlertSnapshot {
  return {
    trips: [],
    incidents: [],
    payouts: [],
    unmatchedPaymentEvents: [],
    routes: [],
    vehicles: [],
    now,
    ...overrides
  };
}

test("derives critical, warning, and informational alerts in severity order", () => {
  const result = deriveOperationsAlerts(snapshot({
    trips: [
      { id: "trip-no-gps", status: "IN_TRANSIT", scheduledAt: new Date("2026-11-03T11:40:00Z"), startedAt: new Date("2026-11-03T11:45:00Z"), routeName: "Nairobi to Thika", vehicleLabel: "DEMO-01 (KDA 001A)", latestLocationAt: null },
      { id: "trip-late", status: "SCHEDULED", scheduledAt: new Date("2026-11-03T11:30:00Z"), startedAt: null, routeName: "Nairobi to Kisumu", vehicleLabel: "DEMO-02 (KBZ 777B)", latestLocationAt: null },
      { id: "trip-long", status: "IN_TRANSIT", scheduledAt: new Date("2026-11-03T05:00:00Z"), startedAt: new Date("2026-11-03T05:30:00Z"), routeName: "Nairobi to Mombasa", vehicleLabel: "DEMO-03 (KDD 999C)", latestLocationAt: new Date("2026-11-03T11:58:00Z") }
    ],
    incidents: [
      { id: "incident-1", category: "ACCIDENT", severity: "CRITICAL", status: "REPORTED", description: "Collision near Juja.", createdAt: new Date("2026-11-03T11:00:00Z") }
    ],
    payouts: [
      { id: "payout-1", status: "RECONCILIATION_REQUIRED", amountMinor: 500000, currency: "KES", phone: "+254700000010", requestedAt: new Date("2026-11-03T10:00:00Z") }
    ],
    unmatchedPaymentEvents: [
      { id: "event-1", provider: "MPESA", providerEventId: "QK123", eventType: "STK_CALLBACK", receivedAt: new Date("2026-11-03T11:30:00Z") }
    ],
    routes: [{ id: "route-1", name: "Nairobi to Nakuru", activeFareCount: 0 }],
    vehicles: [{ id: "vehicle-1", fleetNumber: "DEMO-09", plateNumber: "KDA 009Z", driverAssignmentCount: 0 }]
  }));

  assert.equal(result.counts.critical, 3);
  assert.equal(result.counts.warning, 3);
  assert.equal(result.counts.info, 2);
  assert.equal(result.counts.total, 8);
  assert.deepEqual(result.alerts.map((alert) => alert.severity), [
    "CRITICAL", "CRITICAL", "CRITICAL", "WARNING", "WARNING", "WARNING", "INFO", "INFO"
  ]);
  const staleGps = result.alerts.find((alert) => alert.code === "STALE_GPS");
  assert.equal(staleGps?.tripId, "trip-no-gps");
  assert.equal(staleGps?.severity, "CRITICAL");
  assert.equal(result.alerts.find((alert) => alert.code === "TRIP_NOT_STARTED")?.severity, "WARNING");
});

test("stale GPS escalates from warning to critical as the report ages", () => {
  const warning = deriveOperationsAlerts(snapshot({
    trips: [{ id: "trip-1", status: "IN_TRANSIT", scheduledAt: new Date("2026-11-03T11:00:00Z"), startedAt: new Date("2026-11-03T11:05:00Z"), routeName: "Nairobi to Thika", vehicleLabel: "DEMO-01", latestLocationAt: new Date("2026-11-03T11:55:00Z") }]
  }));
  assert.equal(warning.alerts[0]?.code, "STALE_GPS");
  assert.equal(warning.alerts[0]?.severity, "WARNING");
  assert.match(warning.alerts[0]?.detail ?? "", /5 minutes ago/);

  const critical = deriveOperationsAlerts(snapshot({
    trips: [{ id: "trip-1", status: "IN_TRANSIT", scheduledAt: new Date("2026-11-03T11:00:00Z"), startedAt: new Date("2026-11-03T11:05:00Z"), routeName: "Nairobi to Thika", vehicleLabel: "DEMO-01", latestLocationAt: new Date("2026-11-03T11:45:00Z") }]
  }));
  assert.equal(critical.alerts[0]?.severity, "CRITICAL");
});

test("fresh GPS and resolved records do not produce alerts", () => {
  const result = deriveOperationsAlerts(snapshot({
    trips: [{ id: "trip-1", status: "IN_TRANSIT", scheduledAt: new Date("2026-11-03T11:50:00Z"), startedAt: new Date("2026-11-03T11:51:00Z"), routeName: "Nairobi to Thika", vehicleLabel: "DEMO-01", latestLocationAt: new Date("2026-11-03T11:59:30Z") }],
    incidents: [{ id: "incident-1", category: "ACCIDENT", severity: "CRITICAL", status: "RESOLVED", description: "Resolved.", createdAt: new Date("2026-11-03T10:00:00Z") }],
    payouts: [{ id: "payout-1", status: "PAID", amountMinor: 1000, currency: "KES", phone: "+254700000010", requestedAt: new Date("2026-11-03T09:00:00Z") }],
    unmatchedPaymentEvents: [{ id: "event-1", provider: "MPESA", providerEventId: "QK123", eventType: "STK_CALLBACK", receivedAt: new Date("2026-11-01T09:00:00Z") }]
  }));
  assert.equal(result.counts.total, 0);
});

test("a scheduled trip within the grace period does not alert", () => {
  const result = deriveOperationsAlerts(snapshot({
    trips: [{ id: "trip-1", status: "SCHEDULED", scheduledAt: new Date("2026-11-03T11:50:00Z"), startedAt: null, routeName: "Nairobi to Thika", vehicleLabel: "DEMO-01", latestLocationAt: null }]
  }));
  assert.equal(result.counts.total, 0);
});
