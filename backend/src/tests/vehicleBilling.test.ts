import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VEHICLE_BILLING_GRACE_DAYS,
  VEHICLE_BILLING_REMINDER_DAYS_BEFORE,
  VEHICLE_SUBSCRIPTION_PRICE_MINOR,
  addNairobiCalendarMonths,
  addUtcDays,
  nairobiDayKey,
  vehicleBillingGraceEnd,
  vehicleBillingInvoiceDueAt,
  vehicleBillingPeriod,
  vehicleBillingPeriodKey,
  vehicleBillingReminderSchedule
} from "../modules/billing/vehicleBilling.js";

test("vehicle subscriptions bill KES 2,000 with a three-day grace period", () => {
  assert.equal(VEHICLE_SUBSCRIPTION_PRICE_MINOR, 200_000);
  assert.equal(VEHICLE_BILLING_GRACE_DAYS, 3);
  assert.deepEqual([...VEHICLE_BILLING_REMINDER_DAYS_BEFORE], [7, 3]);
});

test("calendar months preserve Nairobi local time and clamp month-end", () => {
  const anchor = new Date("2026-01-31T07:00:00.000Z"); // 10:00 EAT
  assert.equal(addNairobiCalendarMonths(anchor, 1).toISOString(), "2026-02-28T07:00:00.000Z");
  assert.equal(addNairobiCalendarMonths(anchor, 2).toISOString(), "2026-03-31T07:00:00.000Z");
  assert.equal(addNairobiCalendarMonths(anchor, 12).toISOString(), "2027-01-31T07:00:00.000Z");
});

test("calendar months clamp to a leap-day February", () => {
  const anchor = new Date("2028-01-31T07:00:00.000Z");
  assert.equal(addNairobiCalendarMonths(anchor, 1).toISOString(), "2028-02-29T07:00:00.000Z");
});

test("Nairobi day keys follow local midnight rather than UTC", () => {
  assert.equal(nairobiDayKey(new Date("2026-11-17T20:59:59.000Z")), "2026-11-17");
  assert.equal(nairobiDayKey(new Date("2026-11-17T21:30:00.000Z")), "2026-11-18");
});

test("periods restart from the original anchor instead of the clamped date", () => {
  const anchor = new Date("2026-01-31T07:00:00.000Z");
  const first = vehicleBillingPeriod(anchor, 0);
  assert.equal(first.start.toISOString(), "2026-01-31T07:00:00.000Z");
  assert.equal(first.end.toISOString(), "2026-02-28T07:00:00.000Z");

  const second = vehicleBillingPeriod(anchor, 1);
  assert.equal(second.start.toISOString(), "2026-02-28T07:00:00.000Z");
  assert.equal(second.end.toISOString(), "2026-03-31T07:00:00.000Z");
});

test("activation and renewal invoices have collision-safe period keys", () => {
  const periodStart = new Date("2026-02-28T07:00:00.000Z");
  assert.equal(vehicleBillingPeriodKey("ACTIVATION", periodStart), "ACT:2026-02-28T07:00:00.000Z");
  assert.equal(vehicleBillingPeriodKey("RENEWAL", periodStart), "REN:2026-02");
});

test("an activation invoice is due on issue while a renewal is due at period start", () => {
  const issuedAt = new Date("2026-01-20T09:00:00.000Z");
  const periodStart = new Date("2026-01-31T07:00:00.000Z");
  assert.equal(vehicleBillingInvoiceDueAt("ACTIVATION", periodStart, issuedAt).toISOString(), issuedAt.toISOString());
  assert.equal(vehicleBillingInvoiceDueAt("RENEWAL", periodStart, issuedAt).toISOString(), periodStart.toISOString());
});

test("grace and reminder dates are derived from the due date", () => {
  const dueAt = new Date("2026-02-28T07:00:00.000Z");
  assert.equal(vehicleBillingGraceEnd(dueAt).toISOString(), "2026-03-03T07:00:00.000Z");
  assert.equal(addUtcDays(dueAt, -7).toISOString(), "2026-02-21T07:00:00.000Z");

  const reminders = vehicleBillingReminderSchedule({
    dueAt,
    graceEndsAt: vehicleBillingGraceEnd(dueAt)
  });
  assert.deepEqual(reminders.map((reminder) => reminder.key), ["D7", "D3", "DUE", "GRACE"]);
  assert.deepEqual(
    reminders.map((reminder) => reminder.at.toISOString()),
    [
      "2026-02-21T07:00:00.000Z",
      "2026-02-25T07:00:00.000Z",
      "2026-02-28T07:00:00.000Z",
      "2026-03-03T07:00:00.000Z"
    ]
  );
});
