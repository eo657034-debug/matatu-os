import { prisma } from "../../db/prisma.js";
import { FLEET_PEAK_WINDOW_DAYS } from "./pricing.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export async function activeVehicleCount(saccoId: string): Promise<number> {
  return prisma.vehicle.count({ where: { saccoId, active: true } });
}

/**
 * Records today's active-vehicle count as a high-water mark. The row is only
 * ever raised, so retiring a vehicle later in the day does not erase what the
 * SACCO ran with. Safe against concurrent writers: a lost create falls through
 * to the conditional update.
 */
export async function captureFleetPeak(saccoId: string, now = new Date()): Promise<number> {
  const count = await activeVehicleCount(saccoId);
  const day = utcDay(now);
  try {
    await prisma.fleetSnapshot.upsert({
      where: { saccoId_day: { saccoId, day } },
      create: { saccoId, day, activeVehicles: count },
      update: {}
    });
  } catch {
    // Another request created today's row first; the update below still raises it.
  }
  await prisma.fleetSnapshot.updateMany({
    where: { saccoId, day, activeVehicles: { lt: count } },
    data: { activeVehicles: count }
  });
  return count;
}

/**
 * The highest active-vehicle count seen in the trailing window, including the
 * live count so a SACCO that grew since the last snapshot is priced correctly.
 */
export async function peakActiveVehicles(saccoId: string, now = new Date()): Promise<number> {
  const since = new Date(utcDay(now).getTime() - (FLEET_PEAK_WINDOW_DAYS - 1) * DAY_MS);
  const [snapshotPeak, liveCount] = await Promise.all([
    prisma.fleetSnapshot.aggregate({
      where: { saccoId, day: { gte: since } },
      _max: { activeVehicles: true }
    }),
    activeVehicleCount(saccoId)
  ]);
  return Math.max(snapshotPeak._max.activeVehicles ?? 0, liveCount);
}

/** Daily safety net so a SACCO that changes nothing still leaves a trail. */
export async function captureAllFleetPeaks(now = new Date()): Promise<number> {
  const saccos = await prisma.sacco.findMany({ where: { active: true }, select: { id: true } });
  for (const sacco of saccos) {
    await captureFleetPeak(sacco.id, now);
  }
  return saccos.length;
}
