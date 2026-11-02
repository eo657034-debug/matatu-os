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

  await tx.financialLedgerEntry.createMany({
    data: entries
  });

  return {
    saccoShareMinor,
    platformShareMinor,
    ownerShareMinor
  };
}
