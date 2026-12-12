export const LOCATION_FRESHNESS_MS = 90_000;

export function isLocationFresh(recordedAt: Date, now = Date.now()): boolean {
  const ageMs = now - recordedAt.getTime();
  return ageMs >= 0 && ageMs <= LOCATION_FRESHNESS_MS;
}

export function isGpsBatchSampleAcceptable(
  recordedAt: Date,
  latestRecordedAt: Date | null,
  now = Date.now(),
  maxFutureMs = 5 * 60_000
): boolean {
  if (recordedAt.getTime() > now + maxFutureMs) return false;
  if (latestRecordedAt && recordedAt.getTime() < latestRecordedAt.getTime()) return false;
  return true;
}
