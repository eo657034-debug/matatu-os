import type { SubscriptionOrder, SubscriptionSummary, SubscriptionTierSummary } from "@matatu/shared-types";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { subscriptionMpesaCredentials } from "./platformMpesa.js";
import { activeVehicleCount, peakActiveVehicles } from "./fleetPeak.js";
import { SUBSCRIPTION_TERM_DAYS, SUBSCRIPTION_TIERS, subscriptionPriceMinor } from "./pricing.js";

export const STALE_PENDING_MS = 15 * 60_000;

export function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return "***";
  return `${digits.slice(0, 4)}***${digits.slice(-2)}`;
}

const TIER_SUMMARIES: SubscriptionTierSummary[] = SUBSCRIPTION_TIERS.map((tier) => ({
  label: tier.label,
  minVehicles: tier.minVehicles,
  maxVehicles: tier.maxVehicles,
  amountMinor: tier.amountMinor
}));

export function toOrder(row: {
  id: string;
  status: string;
  source: string;
  vehiclePeak: number;
  amountMinor: number;
  currency: string;
  termDays: number;
  phone: string | null;
  providerRef: string | null;
  failureReason: string | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}): SubscriptionOrder {
  return {
    id: row.id,
    status: row.status as SubscriptionOrder["status"],
    source: row.source as SubscriptionOrder["source"],
    vehiclePeak: row.vehiclePeak,
    amountMinor: row.amountMinor,
    currency: row.currency,
    termDays: row.termDays,
    phoneMasked: maskPhone(row.phone),
    receipt: row.providerRef,
    failureReason: row.failureReason,
    startsAt: row.startsAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString()
  };
}

export async function buildSubscriptionSummary(saccoId: string, now = new Date()): Promise<SubscriptionSummary> {
  const sacco = await prisma.sacco.findUnique({ where: { id: saccoId }, select: { id: true, plan: true } });
  if (!sacco) throw new HttpError(404, "SACCO not found", "SACCO_NOT_FOUND");

  const [active, pending, orders, activeVehicles, peakVehicles] = await Promise.all([
    prisma.subscription.findFirst({
      where: { saccoId, status: "ACTIVE", expiresAt: { gt: now } },
      orderBy: { expiresAt: "desc" }
    }),
    prisma.subscription.findFirst({ where: { saccoId, status: "PENDING" }, orderBy: { createdAt: "desc" } }),
    prisma.subscription.findMany({ where: { saccoId }, orderBy: { createdAt: "desc" }, take: 10 }),
    activeVehicleCount(saccoId),
    peakActiveVehicles(saccoId, now)
  ]);

  const freshPending = pending && now.getTime() - pending.createdAt.getTime() < STALE_PENDING_MS ? pending : null;
  const grandfathered = !active && sacco.plan === "PREMIUM";
  const status: SubscriptionSummary["status"] = active
    ? "ACTIVE"
    : freshPending
      ? "PENDING"
      : sacco.plan === "PREMIUM"
        ? "ACTIVE"
        : orders.some((order) => order.status === "EXPIRED")
          ? "EXPIRED"
          : orders.some((order) => order.status === "CANCELLED")
            ? "CANCELLED"
            : "NONE";

  return {
    saccoId,
    plan: sacco.plan,
    status,
    activeUntil: active?.expiresAt?.toISOString() ?? null,
    grandfathered,
    pending: freshPending
      ? { id: freshPending.id, amountMinor: freshPending.amountMinor, createdAt: freshPending.createdAt.toISOString() }
      : null,
    activeVehicles,
    peakVehicles,
    priceMinor: subscriptionPriceMinor(peakVehicles),
    currency: "KES",
    termDays: SUBSCRIPTION_TERM_DAYS,
    tiers: TIER_SUMMARIES,
    mpesaReady: subscriptionMpesaCredentials() !== null,
    orders: orders.map(toOrder),
    serverTime: now.toISOString()
  };
}
