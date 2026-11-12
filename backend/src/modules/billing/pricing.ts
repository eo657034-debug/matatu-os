export const SUBSCRIPTION_TERM_DAYS = 30;
export const FLEET_PEAK_WINDOW_DAYS = 30;

export interface SubscriptionTier {
  readonly label: string;
  readonly minVehicles: number;
  readonly maxVehicles: number | null;
  readonly amountMinor: number;
}

/**
 * Monthly Premium price by peak active-vehicle count, in whole KES stored as
 * minor units. A SACCO below the first band still pays the KES 10,000 minimum,
 * so an empty or tiny fleet never gets Premium for free.
 */
export const SUBSCRIPTION_TIERS: readonly SubscriptionTier[] = [
  { label: "1–24 vehicles", minVehicles: 1, maxVehicles: 24, amountMinor: 1_000_000 },
  { label: "25–49 vehicles", minVehicles: 25, maxVehicles: 49, amountMinor: 1_500_000 },
  { label: "50+ vehicles", minVehicles: 50, maxVehicles: null, amountMinor: 3_000_000 }
];

export function subscriptionPriceMinor(vehicleCount: number): number {
  const count = Math.max(1, Math.floor(Number.isFinite(vehicleCount) ? vehicleCount : 0));
  const tier = SUBSCRIPTION_TIERS.find(
    (candidate) => count >= candidate.minVehicles && (candidate.maxVehicles === null || count <= candidate.maxVehicles)
  );
  return (tier ?? SUBSCRIPTION_TIERS[0]!).amountMinor;
}

export function subscriptionTermEnd(start: Date, termDays = SUBSCRIPTION_TERM_DAYS): Date {
  return new Date(start.getTime() + termDays * 24 * 60 * 60 * 1000);
}
