import assert from "node:assert/strict";
import test from "node:test";
import { buildTicketSms, sendSms } from "./sms.js";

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

test("sendSms fails closed when SMS credentials are not configured", async () => {
  const result = await sendSms("0712345678", "Test ticket confirmation");
  assert.equal(result.success, false);
  assert.equal(result.recipient, "+254712345678");
  assert.equal(result.status, "SMS_PROVIDER_NOT_CONFIGURED");
});
