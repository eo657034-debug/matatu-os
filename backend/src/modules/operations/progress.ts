import type { ScheduleStatus, TripProgress, TripProgressStage, TripStatus } from "@matatu/shared-types";

export interface ProgressStage {
  id: string;
  name: string;
  sequence: number;
  latitude: number | null;
  longitude: number | null;
}

export interface ProgressPoint {
  latitude: number;
  longitude: number;
  recordedAt: Date | string;
}

export interface ProgressInput {
  tripId: string;
  status: TripStatus;
  scheduledAt: Date;
  startedAt: Date | null;
  stages: ProgressStage[];
  latestLocation: ProgressPoint | null;
  previousLocation?: ProgressPoint | null;
  now?: Date;
}

const EARTH_RADIUS_KM = 6371.0088;
const MAX_ROUTE_OFFSET_KM = 25;
const MAX_ETA_MINUTES = 1440;
const MIN_MEASURED_SPEED_KPH = 2;
const MAX_MEASURED_SPEED_KPH = 140;
const STALE_LOCATION_MINUTES = 10;

function radians(value: number) {
  return (value * Math.PI) / 180;
}

export function haversineKm(first: { latitude: number; longitude: number }, second: { latitude: number; longitude: number }) {
  const latitudeDelta = radians(second.latitude - first.latitude);
  const longitudeDelta = radians(second.longitude - first.longitude);
  const firstLatitude = radians(first.latitude);
  const secondLatitude = radians(second.latitude);
  const a = Math.sin(latitudeDelta / 2) ** 2 + Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

function toDate(value: Date | string) {
  return value instanceof Date ? value : new Date(value);
}

function locatedStages(stages: ProgressStage[]) {
  return [...stages]
    .filter((stage): stage is ProgressStage & { latitude: number; longitude: number } => stage.latitude !== null && stage.longitude !== null)
    .sort((first, second) => first.sequence - second.sequence);
}

function cumulativeDistances(stages: Array<{ latitude: number; longitude: number }>) {
  const cumulative: number[] = [0];
  for (let index = 1; index < stages.length; index += 1) {
    const previous = stages[index - 1];
    const current = stages[index];
    if (!previous || !current) continue;
    cumulative.push((cumulative[index - 1] ?? 0) + haversineKm(previous, current));
  }
  return cumulative;
}

interface SegmentProjection {
  index: number;
  t: number;
  segmentKm: number;
  offsetKm: number;
  alongKm: number;
}

function projectOntoRoute(point: { latitude: number; longitude: number }, stages: Array<{ latitude: number; longitude: number }>): SegmentProjection | null {
  let best: SegmentProjection | null = null;
  for (let index = 0; index < stages.length - 1; index += 1) {
    const start = stages[index];
    const end = stages[index + 1];
    if (!start || !end) continue;
    const latitudeReference = radians((point.latitude + start.latitude + end.latitude) / 3);
    const toX = (longitude: number) => longitude * Math.cos(latitudeReference) * 111.32;
    const toY = (latitude: number) => latitude * 110.574;
    const pointX = toX(point.longitude);
    const pointY = toY(point.latitude);
    const startX = toX(start.longitude);
    const startY = toY(start.latitude);
    const endX = toX(end.longitude);
    const endY = toY(end.latitude);
    const deltaX = endX - startX;
    const deltaY = endY - startY;
    const lengthSquared = deltaX * deltaX + deltaY * deltaY;
    const segmentKm = haversineKm(start, end);
    const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((pointX - startX) * deltaX + (pointY - startY) * deltaY) / lengthSquared));
    const closest = {
      latitude: start.latitude + (end.latitude - start.latitude) * t,
      longitude: start.longitude + (end.longitude - start.longitude) * t
    };
    const offsetKm = haversineKm(point, closest);
    const alongKm = segmentKm * t;
    if (!best || offsetKm < best.offsetKm) best = { index, t, segmentKm, offsetKm, alongKm };
  }
  return best;
}

function measuredSpeedKph(previous: ProgressPoint | null | undefined, latest: ProgressPoint) {
  if (!previous) return null;
  const previousAt = toDate(previous.recordedAt);
  const latestAt = toDate(latest.recordedAt);
  const hours = (latestAt.getTime() - previousAt.getTime()) / 3_600_000;
  if (hours < 5 / 3600 || hours > 10 / 60) return null;
  const speed = haversineKm(previous, latest) / hours;
  if (!Number.isFinite(speed) || speed < MIN_MEASURED_SPEED_KPH || speed > MAX_MEASURED_SPEED_KPH) return null;
  return Math.round(speed * 10) / 10;
}

function startDelayMinutes(input: ProgressInput, now: Date) {
  if (input.startedAt) return Math.round((input.startedAt.getTime() - input.scheduledAt.getTime()) / 60_000);
  if (["SCHEDULED", "BOARDING"].includes(input.status) && now.getTime() > input.scheduledAt.getTime()) {
    return Math.round((now.getTime() - input.scheduledAt.getTime()) / 60_000);
  }
  return null;
}

function classifySchedule(delayMinutes: number | null, status: TripStatus, started: boolean): ScheduleStatus {
  if (delayMinutes === null) return "UNKNOWN";
  if (started) {
    if (delayMinutes <= -5) return "EARLY";
    if (delayMinutes <= 15) return "ON_TIME";
    return "LATE";
  }
  if (["COMPLETED", "CANCELLED"].includes(status)) return "UNKNOWN";
  return delayMinutes > 15 ? "LATE" : "ON_TIME";
}

function stageSnapshot(
  stages: Array<{ id: string; name: string; sequence: number }>,
  distances: number[],
  startIndex: number,
  currentAlongKm: number,
  speedKph: number | null,
  now: Date
): TripProgressStage[] {
  const snapshot: TripProgressStage[] = [];
  for (let index = startIndex; index < stages.length && snapshot.length < 5; index += 1) {
    const stage = stages[index];
    if (!stage) continue;
    const stageAlong = distances[index] ?? currentAlongKm;
    const distanceKm = Math.max(0, Math.round((stageAlong - currentAlongKm) * 10) / 10);
    const etaMinutes = speedKph && speedKph > 0 ? Math.min(MAX_ETA_MINUTES, Math.round((distanceKm / speedKph) * 60)) : null;
    snapshot.push({
      id: stage.id,
      name: stage.name,
      sequence: stage.sequence,
      distanceKm,
      etaMinutes,
      etaAt: etaMinutes === null ? null : new Date(now.getTime() + etaMinutes * 60_000).toISOString()
    });
  }
  return snapshot;
}

export function computeTripProgress(input: ProgressInput): TripProgress {
  const now = input.now ?? new Date();
  const computedAt = now.toISOString();
  const located = locatedStages(input.stages);
  const distances = cumulativeDistances(located);
  const totalKm = located.length > 1 ? distances[distances.length - 1] ?? 0 : null;
  const delay = startDelayMinutes(input, now);
  const scheduleStatus = classifySchedule(delay, input.status, Boolean(input.startedAt));

  const base = {
    tripId: input.tripId,
    status: input.status,
    computedAt,
    scheduleStatus,
    startDelayMinutes: delay
  };

  if (input.status === "CANCELLED") {
    return {
      ...base,
      basis: "TRIP_STATE",
      progressPercent: null,
      travelledKm: null,
      remainingKm: null,
      speedKph: null,
      nextStage: null,
      destinationEtaMinutes: null,
      destinationEtaAt: null,
      upcomingStages: [],
      message: "This trip was cancelled, so no live progress is available."
    };
  }

  if (input.status === "COMPLETED") {
    return {
      ...base,
      basis: "TRIP_STATE",
      progressPercent: 100,
      travelledKm: totalKm,
      remainingKm: 0,
      speedKph: null,
      nextStage: null,
      destinationEtaMinutes: 0,
      destinationEtaAt: computedAt,
      upcomingStages: [],
      message: "This trip is completed."
    };
  }

  if (!input.latestLocation) {
    return {
      ...base,
      basis: "UNAVAILABLE",
      progressPercent: null,
      travelledKm: null,
      remainingKm: totalKm,
      speedKph: null,
      nextStage: null,
      destinationEtaMinutes: null,
      destinationEtaAt: null,
      upcomingStages: [],
      message: input.status === "IN_TRANSIT"
        ? "This trip is in transit but no driver GPS report has been received yet."
        : "Live progress starts after the trip begins reporting GPS."
    };
  }

  if (located.length < 2 || totalKm === null || totalKm <= 0) {
    return {
      ...base,
      basis: "UNAVAILABLE",
      progressPercent: null,
      travelledKm: null,
      remainingKm: null,
      speedKph: null,
      nextStage: null,
      destinationEtaMinutes: null,
      destinationEtaAt: null,
      upcomingStages: [],
      message: "The route does not have coordinates for at least two stages, so progress and ETA cannot be estimated."
    };
  }

  const projection = projectOntoRoute(input.latestLocation, located);
  if (!projection) {
    return {
      ...base,
      basis: "UNAVAILABLE",
      progressPercent: null,
      travelledKm: null,
      remainingKm: totalKm,
      speedKph: null,
      nextStage: null,
      destinationEtaMinutes: null,
      destinationEtaAt: null,
      upcomingStages: [],
      message: "Progress could not be projected onto the route."
    };
  }

  if (projection.offsetKm > MAX_ROUTE_OFFSET_KM) {
    return {
      ...base,
      basis: "UNAVAILABLE",
      progressPercent: null,
      travelledKm: null,
      remainingKm: null,
      speedKph: null,
      nextStage: null,
      destinationEtaMinutes: null,
      destinationEtaAt: null,
      upcomingStages: [],
      message: "The latest GPS report is too far from this route to estimate progress."
    };
  }

  const latestAt = toDate(input.latestLocation.recordedAt);
  const locationAgeMinutes = Math.max(0, Math.round((now.getTime() - latestAt.getTime()) / 60_000));
  const locationIsStale = locationAgeMinutes > STALE_LOCATION_MINUTES;
  const speedKph = locationIsStale ? null : measuredSpeedKph(input.previousLocation, input.latestLocation);
  const travelledKm = (distances[projection.index] ?? 0) + projection.alongKm;
  const remainingKm = Math.max(0, totalKm - travelledKm);
  const progressPercent = Math.round(Math.max(0, Math.min(100, (travelledKm / totalKm) * 100)) * 10) / 10;
  const currentStageComplete = projection.t >= 0.98;
  const nextIndex = projection.index + (currentStageComplete ? 2 : 1);
  const upcoming = stageSnapshot(located, distances, Math.min(nextIndex, located.length - 1), travelledKm, speedKph, now);
  const nextStage = upcoming[0] ?? null;
  const destination = upcoming[upcoming.length - 1] ?? null;
  const destinationEtaMinutes = destination?.etaMinutes ?? null;

  return {
    ...base,
    basis: "GPS",
    progressPercent,
    travelledKm: Math.round(travelledKm * 10) / 10,
    remainingKm: Math.round(remainingKm * 10) / 10,
    speedKph,
    nextStage,
    destinationEtaMinutes,
    destinationEtaAt: destination?.etaAt ?? null,
    upcomingStages: upcoming,
    message: locationIsStale
      ? `The latest GPS report is ${locationAgeMinutes} minutes old. Progress reflects that last known position; a live ETA needs fresh driver reports.`
      : speedKph === null
        ? "Progress is based on the latest GPS report. ETA needs two recent points at driving speed."
        : "Progress and ETA are based on the latest driver GPS reports and route stage coordinates."
  };
}
