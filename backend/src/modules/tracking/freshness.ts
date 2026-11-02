export const LOCATION_FRESHNESS_MS = 90_000;

export function isLocationFresh(recordedAt: Date, now = Date.now()): boolean {
  const ageMs = now - recordedAt.getTime();
  return ageMs >= 0 && ageMs <= LOCATION_FRESHNESS_MS;
}
