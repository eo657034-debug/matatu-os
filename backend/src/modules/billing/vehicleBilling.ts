export const VEHICLE_BILLING_TIME_ZONE = "Africa/Nairobi";
export const NAIROBI_UTC_OFFSET_MINUTES = 180;
export const VEHICLE_BILLING_CURRENCY = "KES";
export const VEHICLE_SUBSCRIPTION_PRICE_MINOR = 200_000;
export const VEHICLE_BILLING_GRACE_DAYS = 3;
export const VEHICLE_BILLING_INVOICE_LEAD_DAYS = 7;
export const VEHICLE_BILLING_REMINDER_DAYS_BEFORE = [7, 3] as const;

export type VehicleBillingInvoiceKind = "ACTIVATION" | "RENEWAL";

const DAY_MS = 24 * 60 * 60 * 1000;

const nairobiFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: VEHICLE_BILLING_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
});

export interface NairobiDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

export interface VehicleBillingPeriod {
  start: Date;
  end: Date;
}

export interface VehicleBillingReminder {
  key: string;
  at: Date;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

function readPart(values: Record<string, string>, key: string): number {
  const raw = values[key];
  if (raw === undefined) throw new Error(`Missing ${key} in Nairobi timestamp`);
  return Number(raw);
}

/**
 * Calendar arithmetic is anchored to Africa/Nairobi, not UTC. Kenya has no
 * daylight-saving transitions, so a fixed offset is exact and avoids drifting
 * renewal times by an hour around UTC midnight.
 */
export function nairobiDateParts(date: Date): NairobiDateParts {
  const values: Record<string, string> = {};
  for (const part of nairobiFormatter.formatToParts(date)) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  return {
    year: readPart(values, "year"),
    month: readPart(values, "month"),
    day: readPart(values, "day"),
    hour: readPart(values, "hour") % 24,
    minute: readPart(values, "minute"),
    second: readPart(values, "second"),
    millisecond: date.getUTCMilliseconds()
  };
}

export function nairobiLocalToUtc(parts: NairobiDateParts): Date {
  const utc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond
  );
  return new Date(utc - NAIROBI_UTC_OFFSET_MINUTES * 60_000);
}

/**
 * Adds calendar months while preserving the Nairobi local time and clamping
 * month-end dates (31 Jan + 1 month = 28/29 Feb, then 31 Mar when adding two
 * months to the original anchor).
 */
export function addNairobiCalendarMonths(anchor: Date, months: number): Date {
  const parts = nairobiDateParts(anchor);
  const shift = Math.trunc(months);
  const targetIndex = parts.month - 1 + shift;
  const targetYear = parts.year + Math.floor(targetIndex / 12);
  const targetMonthIndex = ((targetIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  return nairobiLocalToUtc({
    ...parts,
    year: targetYear,
    month: targetMonthIndex + 1,
    day: Math.min(parts.day, lastDay)
  });
}

export function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + Math.trunc(days) * DAY_MS);
}

export function nairobiDayKey(date: Date): string {
  const parts = nairobiDateParts(date);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

export function nairobiMonthKey(date: Date): string {
  const parts = nairobiDateParts(date);
  return `${parts.year}-${pad(parts.month)}`;
}

export function vehicleBillingPeriod(anchor: Date, periodIndex: number): VehicleBillingPeriod {
  const index = Math.trunc(periodIndex);
  return {
    start: addNairobiCalendarMonths(anchor, index),
    end: addNairobiCalendarMonths(anchor, index + 1)
  };
}

export function vehicleBillingPeriodKey(kind: VehicleBillingInvoiceKind, periodStart: Date): string {
  return kind === "ACTIVATION"
    ? `ACT:${periodStart.toISOString()}`
    : `REN:${nairobiMonthKey(periodStart)}`;
}

export function vehicleBillingInvoiceDueAt(
  kind: VehicleBillingInvoiceKind,
  periodStart: Date,
  issuedAt: Date
): Date {
  return kind === "ACTIVATION" ? issuedAt : periodStart;
}

export function vehicleBillingGraceEnd(dueAt: Date, graceDays = VEHICLE_BILLING_GRACE_DAYS): Date {
  return addUtcDays(dueAt, Math.max(0, graceDays));
}

export function vehicleBillingReminderSchedule(input: {
  dueAt: Date;
  graceEndsAt: Date;
  reminderDaysBefore?: readonly number[];
}): VehicleBillingReminder[] {
  const offsets = input.reminderDaysBefore ?? VEHICLE_BILLING_REMINDER_DAYS_BEFORE;
  const reminders: VehicleBillingReminder[] = [];
  const seen = new Set<string>();
  for (const offset of offsets) {
    const days = Math.abs(Math.trunc(offset));
    const key = `D${days}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reminders.push({ key, at: addUtcDays(input.dueAt, -days) });
  }
  if (!seen.has("DUE")) {
    seen.add("DUE");
    reminders.push({ key: "DUE", at: input.dueAt });
  }
  if (!seen.has("GRACE")) {
    reminders.push({ key: "GRACE", at: input.graceEndsAt });
  }
  return reminders.sort((left, right) => left.at.getTime() - right.at.getTime());
}
