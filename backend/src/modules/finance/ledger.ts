import { prisma } from "../../db/prisma.js";

export interface SplitCalculation {
  grossMinor: number;
  saccoShareMinor: number;
  platformShareMinor: number;
  ownerShareMinor: number;
}

/**
 * Calculates revenue split based on SACCO rules or defaults:
 * Defaults: 10% SACCO management fee, 2.5% platform fee, 87.5% vehicle owner payout
 */
export async function calculateRevenueSplit(saccoId: string, grossAmountMinor: number): Promise<SplitCalculation> {
  const rule = await prisma.revenueSplitRule.findFirst({
    where: { saccoId, active: true }
  });

  const saccoPercent = rule?.saccoFeePercent ?? 10.0;
  const platformPercent = rule?.platformFeePercent ?? 2.5;
  const ownerPercent = rule?.ownerSharePercent ?? (100.0 - saccoPercent - platformPercent);

  const saccoShareMinor = Math.round((grossAmountMinor * saccoPercent) / 100);
  const platformShareMinor = Math.round((grossAmountMinor * platformPercent) / 100);
  const ownerShareMinor = grossAmountMinor - saccoShareMinor - platformShareMinor;

  return {
    grossMinor: grossAmountMinor,
    saccoShareMinor,
    platformShareMinor,
    ownerShareMinor
  };
}

/**
 * Creates immutable double-entry ledger records upon payment verification
 */
export async function recordPaymentSplitLedger(tx: any, params: {
  saccoId: string;
  paymentId: string;
  tripId?: string;
  vehicleOwnerUserId?: string | null;
  grossAmountMinor: number;
  currency?: string;
  reference: string;
}) {
  const { saccoId, paymentId, tripId, vehicleOwnerUserId, grossAmountMinor, currency = "KES", reference } = params;

  // Retrieve SACCO split percentages
  const rule = await tx.revenueSplitRule.findFirst({ where: { saccoId, active: true } });
  const saccoPercent = rule?.saccoFeePercent ?? 10.0;
  const platformPercent = rule?.platformFeePercent ?? 2.5;

  const saccoShareMinor = Math.round((grossAmountMinor * saccoPercent) / 100);
  const platformShareMinor = Math.round((grossAmountMinor * platformPercent) / 100);
  const ownerShareMinor = grossAmountMinor - saccoShareMinor - platformShareMinor;

  const entries = [
    {
      saccoId,
      tripId,
      paymentId,
      accountType: "SACCO_REVENUE_SHARE" as const,
      amountMinor: saccoShareMinor,
      currency,
      reference: `SACCO-FEE-${reference}`
    },
    {
      saccoId,
      tripId,
      paymentId,
      accountType: "PLATFORM_FEE" as const,
      amountMinor: platformShareMinor,
      currency,
      reference: `PLATFORM-FEE-${reference}`
    },
    {
      saccoId,
      tripId,
      paymentId,
      accountType: "VEHICLE_OWNER_PAYOUT" as const,
      beneficiaryId: vehicleOwnerUserId ?? null,
      amountMinor: ownerShareMinor,
      currency,
      reference: `OWNER-PAYOUT-${reference}`
    }
  ];

  // (paymentId, accountType) is unique, so a replayed callback cannot
  // double-credit any split line.
  await tx.financialLedgerEntry.createMany({
    data: entries,
    skipDuplicates: true
  });

  return {
    saccoShareMinor,
    platformShareMinor,
    ownerShareMinor
  };
}

/**
 * Reverses the split accruals that funded a refund so the SACCO stops owing
 * the owner a share of money it has given back. Reversals are negative rows
 * without a paymentId so the original accrual stays auditable and the unique
 * (paymentId, accountType) index keeps its replay guarantee. Each reversal
 * carries a deterministic reference derived from the original line, so a
 * repeat call is a no-op rather than a double debit.
 */
export async function recordRefundSplitReversal(tx: any, params: {
  saccoId: string;
  bookingId: string;
  refundAmountMinor: number;
}): Promise<{ reversedMinor: number }> {
  const { saccoId, bookingId, refundAmountMinor } = params;
  if (refundAmountMinor <= 0) return { reversedMinor: 0 };

  const payments = await tx.payment.findMany({
    where: { bookingId, status: "VERIFIED" },
    select: { id: true, amountMinor: true }
  });
  const totalPaidMinor = payments.reduce((sum: number, payment: { amountMinor: number }) => sum + payment.amountMinor, 0);
  if (totalPaidMinor <= 0) return { reversedMinor: 0 };

  const reversals: Array<{
    saccoId: string;
    tripId: string | null;
    paymentId: null;
    accountType: string;
    beneficiaryId: string | null;
    amountMinor: number;
    currency: string;
    reference: string;
  }> = [];

  for (const payment of payments) {
    const originals = await tx.financialLedgerEntry.findMany({
      where: { paymentId: payment.id, payoutId: null },
      select: { accountType: true, amountMinor: true, currency: true, tripId: true, beneficiaryId: true, reference: true }
    });
    if (originals.length === 0) continue;

    const refundedForPayment = Math.round((payment.amountMinor * refundAmountMinor) / totalPaidMinor);
    if (refundedForPayment <= 0) continue;
    const ratio = refundedForPayment / payment.amountMinor;

    const ownerLine = originals.find((entry: { accountType: string }) => entry.accountType === "VEHICLE_OWNER_PAYOUT");
    const otherLines = originals.filter((entry: { accountType: string }) => entry.accountType !== "VEHICLE_OWNER_PAYOUT");
    let allocated = 0;
    for (const entry of otherLines) {
      const amount = Math.round(entry.amountMinor * ratio);
      if (amount === 0) continue;
      allocated += amount;
      reversals.push({
        saccoId,
        tripId: entry.tripId,
        paymentId: null,
        accountType: entry.accountType,
        beneficiaryId: entry.beneficiaryId,
        amountMinor: -amount,
        currency: entry.currency,
        reference: `REFUND-REVERSAL-${entry.reference}`
      });
    }
    if (ownerLine) {
      const ownerAmount = refundedForPayment - allocated;
      if (ownerAmount !== 0) {
        reversals.push({
          saccoId,
          tripId: ownerLine.tripId,
          paymentId: null,
          accountType: "VEHICLE_OWNER_PAYOUT",
          beneficiaryId: ownerLine.beneficiaryId,
          amountMinor: -ownerAmount,
          currency: ownerLine.currency,
          reference: `REFUND-REVERSAL-${ownerLine.reference}`
        });
      }
    }
  }

  if (reversals.length === 0) return { reversedMinor: 0 };
  const seen = await tx.financialLedgerEntry.findMany({
    where: { reference: { in: reversals.map((entry) => entry.reference) } },
    select: { reference: true }
  });
  const alreadyPosted = new Set(seen.map((entry: { reference: string }) => entry.reference));
  const pending = reversals.filter((entry) => !alreadyPosted.has(entry.reference));
  if (pending.length === 0) return { reversedMinor: 0 };

  await tx.financialLedgerEntry.createMany({ data: pending });
  return { reversedMinor: -pending.reduce((sum, entry) => sum + entry.amountMinor, 0) };
}
