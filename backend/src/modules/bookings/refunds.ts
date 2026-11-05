import type { TripStatus } from "@matatu/shared-types";

export type RefundPolicy = "FULL" | "HALF" | "NONE";

export interface RefundDecision {
  policy: RefundPolicy;
  amountMinor: number;
  explanation: string;
}

const FREE_CANCELLATION_MINUTES = 60;

export function calculateRefund(input: {
  fareAmountMinor: number | null;
  scheduledAt: Date;
  tripStatus: TripStatus;
  now: Date;
}): RefundDecision {
  const fare = Math.max(0, input.fareAmountMinor ?? 0);
  if (fare === 0) {
    return { policy: "NONE", amountMinor: 0, explanation: "This booking has no paid fare on record, so there is nothing to refund." };
  }
  if (input.tripStatus === "CANCELLED") {
    return { policy: "FULL", amountMinor: fare, explanation: "The SACCO cancelled this trip, so the full fare is refundable." };
  }
  if (input.tripStatus === "IN_TRANSIT" || input.tripStatus === "COMPLETED") {
    return { policy: "NONE", amountMinor: 0, explanation: "The trip has already departed, so this fare is no longer refundable." };
  }

  const minutesToDeparture = (input.scheduledAt.getTime() - input.now.getTime()) / 60_000;
  if (minutesToDeparture >= FREE_CANCELLATION_MINUTES) {
    return { policy: "FULL", amountMinor: fare, explanation: `Cancelled at least ${FREE_CANCELLATION_MINUTES} minutes before departure, so the full fare is refundable.` };
  }
  if (minutesToDeparture > 0) {
    return { policy: "HALF", amountMinor: Math.round(fare / 2), explanation: `Cancelled within ${FREE_CANCELLATION_MINUTES} minutes of departure, so half the fare is refundable.` };
  }
  return { policy: "NONE", amountMinor: 0, explanation: "The scheduled departure time has passed, so this fare is no longer refundable." };
}
