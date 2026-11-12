import { prisma } from "../../db/prisma.js";
import { recordAudit } from "../audit/audit.js";
import { queryStkStatus, type StkQueryResult } from "../payments/provider.js";
import { isDarajaCheckoutId, queryStkSafely, type StkStatusLookup } from "../payments/stkStatus.js";
import { subscriptionMpesaCredentials } from "./platformMpesa.js";

/**
 * Lapses subscriptions whose paid term has ended and, when that was the only
 * reason a SACCO had Premium, drops it back to BASIC. A SACCO that a platform
 * CREATOR provisioned as Premium without a subscription row is grandfathered:
 * no expiry sweep will ever touch it.
 */
export interface SubscriptionExpiryResult {
  expired: number;
  downgraded: number;
}

export async function expireLapsedSubscriptions(now = new Date()): Promise<SubscriptionExpiryResult> {
  const lapsed = await prisma.subscription.findMany({
    where: { status: "ACTIVE", expiresAt: { lte: now } },
    select: { id: true, saccoId: true, expiresAt: true },
    orderBy: { expiresAt: "asc" },
    take: 500
  });

  let expired = 0;
  let downgraded = 0;
  for (const subscription of lapsed) {
    const outcome = await prisma.$transaction(async (tx) => {
      const claimed = await tx.subscription.updateMany({
        where: { id: subscription.id, status: "ACTIVE", expiresAt: { lte: now } },
        data: { status: "EXPIRED" }
      });
      if (claimed.count !== 1) return { expired: false, downgraded: false };

      // A renewal may already be active; only remove Premium when nothing else covers the SACCO.
      const stillCovered = await tx.subscription.count({
        where: { saccoId: subscription.saccoId, status: "ACTIVE", expiresAt: { gt: now } }
      });
      let dropped = false;
      if (stillCovered === 0) {
        const change = await tx.sacco.updateMany({
          where: { id: subscription.saccoId, plan: "PREMIUM" },
          data: { plan: "BASIC" }
        });
        dropped = change.count === 1;
      }

      await recordAudit({
        actorId: null,
        action: "SUBSCRIPTION_EXPIRED",
        entity: "Subscription",
        entityId: subscription.id,
        metadata: { saccoId: subscription.saccoId, expiresAt: subscription.expiresAt?.toISOString() ?? null, downgraded: dropped }
      }, tx);

      return { expired: true, downgraded: dropped };
    });
    if (outcome.expired) expired += 1;
    if (outcome.downgraded) downgraded += 1;
  }

  return { expired, downgraded };
}

export interface StaleSubscriptionSweepResult {
  cancelled: number;
  reconciliation: number;
  orderIds: string[];
}

// Keeps one sweep from fanning out more Daraja queries than the settlement sweep allows.
const SUBSCRIPTION_STK_QUERY_BUDGET = 25;

/** Queries a Premium order on the platform short code, which is where subscriptions are billed. */
export async function lookupSubscriptionStkStatus(checkoutRequestId: string): Promise<StkQueryResult | null> {
  const credentials = subscriptionMpesaCredentials();
  if (!credentials) return null;
  return queryStkStatus(credentials, checkoutRequestId);
}

/**
 * Closes checkout attempts a payer abandoned so the next attempt is not blocked. Premium orders
 * are checked with Daraja first: a terminal failure cancels with the provider's reason, while a
 * success, a live prompt, or an unavailable query is cancelled as unconfirmed and audited for
 * reconciliation — the payer may have been charged and the callback simply never arrived.
 */
export async function cancelStaleSubscriptionOrders(
  now = new Date(),
  ttlMs = 15 * 60_000,
  lookup: StkStatusLookup = lookupSubscriptionStkStatus
): Promise<StaleSubscriptionSweepResult> {
  const cutoff = new Date(now.getTime() - ttlMs);
  const stale = await prisma.subscription.findMany({
    where: { status: "PENDING", createdAt: { lte: cutoff } },
    select: { id: true, saccoId: true, checkoutRequestId: true, amountMinor: true },
    orderBy: { createdAt: "asc" },
    take: 500
  });

  const cancelledIds: string[] = [];
  const reconciliationIds: string[] = [];
  let budget = SUBSCRIPTION_STK_QUERY_BUDGET;

  for (const order of stale) {
    let query: StkQueryResult | null = null;
    if (isDarajaCheckoutId(order.checkoutRequestId)) {
      if (budget === 0) continue; // next sweep; never cancel a real attempt without evidence
      budget -= 1;
      query = await queryStkSafely(lookup, order.checkoutRequestId);
    }
    const reconciliation = query !== null && query.outcome !== "TERMINAL_FAILURE";
    const failureReason = reconciliation
      ? "M-Pesa did not report a final result for this payment. Reconcile it before retrying."
      : query
        ? `M-Pesa did not complete this payment: ${query.description}`
        : "Payment request expired before confirmation";

    const claimed = await prisma.subscription.updateMany({
      where: { id: order.id, status: "PENDING" },
      data: { status: "CANCELLED", failureReason: failureReason.slice(0, 300) }
    });
    if (claimed.count !== 1) continue;

    if (reconciliation) {
      reconciliationIds.push(order.id);
      await recordAudit({
        action: "SUBSCRIPTION_RECONCILIATION_REQUIRED",
        entity: "Subscription",
        entityId: order.id,
        metadata: {
          saccoId: order.saccoId,
          checkoutRequestId: order.checkoutRequestId,
          amountMinor: order.amountMinor,
          outcome: query?.outcome ?? "UNKNOWN",
          resultCode: query?.resultCode ?? null,
          resultDescription: query?.description ?? null
        }
      });
    } else {
      cancelledIds.push(order.id);
    }
  }

  return { cancelled: cancelledIds.length, reconciliation: reconciliationIds.length, orderIds: [...cancelledIds, ...reconciliationIds] };
}
