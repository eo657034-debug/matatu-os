import { prisma } from "../db/prisma.js";
import { recordAudit } from "../modules/audit/audit.js";
import type { StkQueryResult } from "../modules/payments/provider.js";
import { createSaccoStkLookup, isDarajaCheckoutId, queryStkSafely, type StkStatusLookup, type StkStatusLookupFactory } from "../modules/payments/stkStatus.js";
import { stalePaymentsClosed, stalePaymentsReconciliationRequired, stalePayoutsFlagged } from "../observability/metrics.js";

/**
 * Settlement sweeps close money flows that Daraja never answered.
 *
 * Before closing an STK attempt the sweep asks Daraja what happened. A terminal failure closes
 * cleanly; a success, a still-processing prompt, an unreadable answer or a tenant without
 * credentials closes as FAILED but records RECONCILIATION_REQUIRED evidence, because the customer
 * may have paid and only an operator can match that against the M-Pesa statement. A live payout
 * that was submitted but never produced a B2C result is likewise moved to RECONCILIATION_REQUIRED;
 * it is never retried or posted to the ledger without an operator decision.
 */

export const STALE_PAYMENT_TTL_MS = 15 * 60_000;
export const STALE_PAYOUT_TTL_MS = 15 * 60_000;
// A sweep never fans out more provider calls than this; older attempts it did not reach stay
// PENDING for the next run instead of being closed without evidence.
export const STK_QUERY_BUDGET_PER_SWEEP = 25;

export interface StalePaymentSweepResult {
  closed: number;
  reconciliation: number;
  paymentIds: string[];
}

export interface StalePayoutSweepResult {
  flagged: number;
  payoutIds: string[];
}

export async function closeStalePendingPayments(
  now = new Date(),
  lookupSacco: StkStatusLookupFactory = createSaccoStkLookup
): Promise<StalePaymentSweepResult> {
  const cutoff = new Date(now.getTime() - STALE_PAYMENT_TTL_MS);
  const stale = await prisma.payment.findMany({
    where: { provider: "MPESA", status: "PENDING", createdAt: { lte: cutoff } },
    select: {
      id: true,
      bookingId: true,
      checkoutRequestId: true,
      amountMinor: true,
      booking: { select: { trip: { select: { saccoId: true } } } }
    },
    orderBy: { createdAt: "asc" },
    take: 500
  });

  const closedIds: string[] = [];
  const reconciliationIds: string[] = [];
  const lookups = new Map<string, StkStatusLookup>();
  let budget = STK_QUERY_BUDGET_PER_SWEEP;

  for (const payment of stale) {
    let query: StkQueryResult | null = null;
    if (isDarajaCheckoutId(payment.checkoutRequestId)) {
      if (budget === 0) continue; // next sweep; never close a real attempt without evidence
      budget -= 1;
      const saccoId = payment.booking.trip.saccoId;
      let lookup = lookups.get(saccoId);
      if (!lookup) {
        lookup = lookupSacco(saccoId);
        lookups.set(saccoId, lookup);
      }
      query = await queryStkSafely(lookup, payment.checkoutRequestId);
    }
    const reconciliation = query !== null && query.outcome !== "TERMINAL_FAILURE";
    const eventId = reconciliation ? `stale-unconfirmed:${payment.id}` : `stale:${payment.id}`;

    const closed = await prisma.$transaction(async (tx) => {
      // Conditional so a callback that verified the payment between the read
      // and this update always wins.
      const claimed = await tx.payment.updateMany({
        where: { id: payment.id, provider: "MPESA", status: "PENDING" },
        data: { status: "FAILED" }
      });
      if (claimed.count !== 1) return false;
      await tx.paymentEvent.upsert({
        where: { providerEventId: eventId },
        create: {
          paymentId: payment.id,
          provider: "MPESA",
          providerEventId: eventId,
          eventType: reconciliation ? "RECONCILIATION_REQUIRED" : "STALE_PAYMENT_CLOSED",
          payload: {
            paymentId: payment.id,
            bookingId: payment.bookingId,
            checkoutRequestId: payment.checkoutRequestId,
            amountMinor: payment.amountMinor,
            reason: query === null ? "STK_RESULT_TIMEOUT" : reconciliation ? "STK_RESULT_UNCONFIRMED" : "STK_TERMINAL_FAILURE",
            ...(query ? { outcome: query.outcome, resultCode: query.resultCode, resultDescription: query.description } : {})
          }
        },
        update: {}
      });
      return true;
    });
    if (!closed) continue;
    if (reconciliation) reconciliationIds.push(payment.id);
    else closedIds.push(payment.id);
  }

  if (closedIds.length > 0) {
    stalePaymentsClosed.inc({}, closedIds.length);
    await recordAudit({
      action: "PAYMENT_STALE_CLOSED",
      entity: "Payment",
      metadata: { count: closedIds.length, paymentIds: closedIds.slice(0, 50) }
    });
  }
  if (reconciliationIds.length > 0) {
    stalePaymentsReconciliationRequired.inc({}, reconciliationIds.length);
    await recordAudit({
      action: "PAYMENT_RECONCILIATION_REQUIRED",
      entity: "Payment",
      metadata: { count: reconciliationIds.length, paymentIds: reconciliationIds.slice(0, 50), reason: "STK_RESULT_UNCONFIRMED" }
    });
  }

  return { closed: closedIds.length, reconciliation: reconciliationIds.length, paymentIds: [...closedIds, ...reconciliationIds] };
}

export async function flagStaleSubmittedPayouts(now = new Date()): Promise<StalePayoutSweepResult> {
  const cutoff = new Date(now.getTime() - STALE_PAYOUT_TTL_MS);
  const stale = await prisma.payout.findMany({
    where: {
      mode: "LIVE",
      status: "PENDING",
      updatedAt: { lte: cutoff },
      // Only payouts that were actually sent to Daraja: conversationId is set
      // on acceptance, and resultCode 0 covers an acceptance without one.
      // Payouts still awaiting second-administrator approval stay PENDING.
      OR: [{ conversationId: { not: null } }, { resultCode: 0 }]
    },
    select: { id: true, saccoId: true, amountMinor: true },
    orderBy: { updatedAt: "asc" },
    take: 500
  });

  const flaggedIds: string[] = [];
  for (const payout of stale) {
    const claimed = await prisma.payout.updateMany({
      where: { id: payout.id, status: "PENDING" },
      data: {
        status: "RECONCILIATION_REQUIRED",
        resultDescription: "No M-Pesa B2C result received within 15 minutes. Reconcile before retrying.".slice(0, 500),
        completedAt: now
      }
    });
    if (claimed.count !== 1) continue;

    flaggedIds.push(payout.id);
    await recordAudit({
      action: "PAYOUT_RECONCILIATION_REQUIRED",
      entity: "Payout",
      entityId: payout.id,
      metadata: { saccoId: payout.saccoId, amountMinor: payout.amountMinor, reason: "B2C_RESULT_TIMEOUT" }
    });
  }

  if (flaggedIds.length > 0) stalePayoutsFlagged.inc({}, flaggedIds.length);
  return { flagged: flaggedIds.length, payoutIds: flaggedIds };
}
