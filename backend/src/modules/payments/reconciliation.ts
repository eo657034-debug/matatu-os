import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { nairobiDateKey } from "../operations/analytics.js";

/**
 * Daily settlement statement for one SACCO. Every figure is derived from rows already stored
 * (payments, payouts, the ledger, provider events) so an operator can tie M-Pesa collections to
 * what the SACCO was owed and what actually left the account, without reading raw callbacks.
 */

export const MAX_RECONCILIATION_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;

interface DayBucket {
  date: string;
  verifiedMinor: number;
  verifiedCount: number;
  pendingMinor: number;
  pendingCount: number;
  failedCount: number;
  refundedMinor: number;
  payoutsPaidMinor: number;
  payoutsPendingMinor: number;
}

/** Midnight East Africa Time (UTC+3, no DST) for a `YYYY-MM-DD` key. */
export function eatDayStart(dateKey: string): Date {
  const [year, month, day] = dateKey.split("-");
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)) - EAT_OFFSET_MS);
}

function describePayload(payload: unknown) {
  const record = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const pick = (key: string): string | number | null => {
    const value = record[key];
    return typeof value === "string" || typeof value === "number" ? value : null;
  };
  return {
    reference: pick("transactionId") ?? pick("checkoutRequestId") ?? pick("billReference"),
    amountMinor: pick("amountMinor"),
    amountKes: pick("amountKes"),
    resultCode: pick("resultCode"),
    reason: pick("reason")
  };
}

export async function buildSaccoReconciliation(saccoId: string, days: number) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_RECONCILIATION_DAYS) {
    throw new HttpError(400, `Reconciliation window must be 1-${MAX_RECONCILIATION_DAYS} days`, "RECONCILIATION_RANGE_INVALID");
  }

  const now = new Date();
  const todayStart = eatDayStart(nairobiDateKey(now));
  const from = new Date(todayStart.getTime() - (days - 1) * DAY_MS);
  const to = new Date(todayStart.getTime() + DAY_MS);

  const [payments, payouts, ledger, openEvents, pendingPayouts] = await Promise.all([
    prisma.payment.findMany({
      where: { booking: { trip: { saccoId } }, createdAt: { gte: from, lt: to } },
      select: { provider: true, status: true, amountMinor: true, createdAt: true }
    }),
    prisma.payout.findMany({
      where: { saccoId, requestedAt: { gte: from, lt: to } },
      select: { status: true, amountMinor: true, requestedAt: true }
    }),
    prisma.financialLedgerEntry.groupBy({
      by: ["accountType"],
      where: { saccoId, payoutId: null, createdAt: { gte: from, lt: to } },
      _sum: { amountMinor: true }
    }),
    prisma.paymentEvent.findMany({
      where: {
        receivedAt: { gte: from },
        eventType: { in: ["RECONCILIATION_REQUIRED", "UNMATCHED_REFERENCE"] },
        OR: [
          { payment: { booking: { trip: { saccoId } } } },
          { payload: { path: ["saccoId"], equals: saccoId } }
        ]
      },
      orderBy: { receivedAt: "desc" },
      take: 100,
      select: { id: true, provider: true, eventType: true, paymentId: true, payload: true, receivedAt: true }
    }),
    prisma.payout.findMany({
      where: { saccoId, status: { in: ["PENDING", "RECONCILIATION_REQUIRED"] } },
      orderBy: { requestedAt: "asc" },
      take: 50,
      select: { id: true, accountType: true, amountMinor: true, currency: true, status: true, approvalRequired: true, requestedAt: true }
    })
  ]);

  const buckets = new Map<string, DayBucket>();
  for (let index = 0; index < days; index += 1) {
    const date = nairobiDateKey(new Date(from.getTime() + index * DAY_MS));
    buckets.set(date, {
      date,
      verifiedMinor: 0,
      verifiedCount: 0,
      pendingMinor: 0,
      pendingCount: 0,
      failedCount: 0,
      refundedMinor: 0,
      payoutsPaidMinor: 0,
      payoutsPendingMinor: 0
    });
  }

  const totals = {
    verifiedMinor: 0,
    verifiedCount: 0,
    pendingMinor: 0,
    pendingCount: 0,
    failedCount: 0,
    refundedMinor: 0,
    cashMinor: 0,
    payoutsPaidMinor: 0,
    payoutsPendingMinor: 0,
    payoutsPendingCount: 0,
    currency: "KES"
  };

  for (const payment of payments) {
    const bucket = buckets.get(nairobiDateKey(payment.createdAt));
    if (payment.provider === "CASH") {
      if (payment.status === "VERIFIED") totals.cashMinor += payment.amountMinor;
      continue;
    }
    if (payment.status === "VERIFIED") {
      totals.verifiedMinor += payment.amountMinor;
      totals.verifiedCount += 1;
      if (bucket) {
        bucket.verifiedMinor += payment.amountMinor;
        bucket.verifiedCount += 1;
      }
    } else if (payment.status === "PENDING") {
      totals.pendingMinor += payment.amountMinor;
      totals.pendingCount += 1;
      if (bucket) {
        bucket.pendingMinor += payment.amountMinor;
        bucket.pendingCount += 1;
      }
    } else if (payment.status === "REFUNDED") {
      totals.refundedMinor += payment.amountMinor;
      if (bucket) bucket.refundedMinor += payment.amountMinor;
    } else {
      totals.failedCount += 1;
      if (bucket) bucket.failedCount += 1;
    }
  }

  for (const payout of payouts) {
    const bucket = buckets.get(nairobiDateKey(payout.requestedAt));
    if (payout.status === "PAID") {
      totals.payoutsPaidMinor += payout.amountMinor;
      if (bucket) bucket.payoutsPaidMinor += payout.amountMinor;
    } else if (payout.status === "PENDING") {
      totals.payoutsPendingMinor += payout.amountMinor;
      totals.payoutsPendingCount += 1;
      if (bucket) bucket.payoutsPendingMinor += payout.amountMinor;
    }
  }

  const accountTotal = (accountType: string) => ledger.find((row) => row.accountType === accountType)?._sum.amountMinor ?? 0;

  return {
    generatedAt: now.toISOString(),
    timeZone: "Africa/Nairobi",
    range: { from: from.toISOString(), to: to.toISOString(), days },
    totals: {
      ...totals,
      saccoShareMinor: accountTotal("SACCO_REVENUE_SHARE"),
      platformFeeMinor: accountTotal("PLATFORM_FEE"),
      ownerPayoutAccruedMinor: accountTotal("VEHICLE_OWNER_PAYOUT"),
      driverAllowanceAccruedMinor: accountTotal("DRIVER_DAILY_ALLOWANCE")
    },
    days: Array.from(buckets.values()),
    reconciliation: {
      openEvents: openEvents.map((event) => ({
        id: event.id,
        provider: event.provider,
        eventType: event.eventType,
        paymentId: event.paymentId,
        receivedAt: event.receivedAt.toISOString(),
        ...describePayload(event.payload)
      })),
      pendingPayouts: pendingPayouts.map((payout) => ({
        id: payout.id,
        accountType: payout.accountType,
        amountMinor: payout.amountMinor,
        currency: payout.currency,
        status: payout.status,
        approvalRequired: payout.approvalRequired,
        requestedAt: payout.requestedAt.toISOString()
      }))
    }
  };
}
