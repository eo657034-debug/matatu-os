import assert from "node:assert/strict";
import test from "node:test";
import { buildTicketSms, buildTripAssignmentSms, buildTripCancelledDriverSms, buildTripCancelledSms, sendSms } from "./sms.js";

test("buildTicketSms formats a clean SMS notification for Kenyan commuters", () => {
  const message = buildTicketSms({
    saccoName: "2NK Sacco",
    bookingReference: "MAT-TEST-123",
    routeOrigin: "Nairobi",
    routeDestination: "Nyeri",
    plateNumber: "KDD 420A",
    departureTime: "08:30 AM",
    seats: 2,
    amountMinor: 80000,
    currency: "KES"
  });

  assert.ok(message.includes("2NK Sacco"));
  assert.ok(message.includes("MAT-TEST-123"));
  assert.ok(message.includes("KDD 420A"));
  assert.ok(message.includes("2 seat(s)"));
  assert.ok(message.includes("KES 800"));
});

test("buildTripAssignmentSms tells the driver what, where, and when in Nairobi time", () => {
  const message = buildTripAssignmentSms({
    saccoName: "2NK Sacco",
    routeName: "Nairobi CBD - Nyeri",
    origin: "Nairobi",
    destination: "Nyeri",
    plateNumber: "KDD 420A",
    scheduledAt: new Date("2026-12-01T03:30:00.000Z")
  });

  assert.ok(message.startsWith("2NK Sacco: new trip Nairobi CBD - Nyeri, Nairobi to Nyeri."));
  assert.ok(message.includes("Vehicle KDD 420A."));
  assert.ok(message.includes("Departs Tue 01 Dec, 06:30."));
  assert.ok(message.includes("Open the driver app"));
});

test("buildTripCancelledSms names the trip, refund amount, and booking", () => {
  const message = buildTripCancelledSms({
    saccoName: "2NK Sacco",
    routeName: "Nairobi CBD - Nyeri",
    scheduledAt: new Date("2026-12-01T03:30:00.000Z"),
    bookingReference: "MAT-1",
    refundAmountMinor: 50000,
    currency: "KES"
  });

  assert.ok(message.includes("on Tue 01 Dec, 06:30 was cancelled."));
  assert.ok(message.includes("KES 500 is queued for refund"));
  assert.ok(message.includes("booking MAT-1"));
});

test("buildTripCancelledDriverSms tells the driver not to depart", () => {
  const message = buildTripCancelledDriverSms({
    saccoName: "2NK Sacco",
    routeName: "Nairobi CBD - Nyeri",
    scheduledAt: new Date("2026-12-01T03:30:00.000Z")
  });

  assert.ok(message.includes("has been cancelled. Do not depart."));
});

test("sendSms fails closed when SMS credentials are not configured", async () => {
  const result = await sendSms("0712345678", "Test ticket confirmation");
  assert.equal(result.success, false);
  assert.equal(result.recipient, "+254712345678");
  assert.equal(result.status, "SMS_PROVIDER_NOT_CONFIGURED");
});
