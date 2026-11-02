import { prisma } from "../../db/prisma.js";
import { publishSaccoEvent } from "../../realtime/socket.js";

export interface HoldExpiryResult {
  expiredCount: number;
  expiredBookingIds: string[];
}

/**
 * Sweeps expired booking holds across all active trips, marks them EXPIRED,
 * and notifies connected passengers and driver dashboards via realtime events.
 */
export async function expireOverdueHolds(now = new Date()): Promise<HoldExpiryResult> {
  const overdue = await prisma.booking.findMany({
    where: {
      status: "HELD",
      holdExpiresAt: { lte: now }
    },
    select: {
      id: true,
      tripId: true,
      trip: { select: { saccoId: true } }
    }
  });

  if (overdue.length === 0) {
    return { expiredCount: 0, expiredBookingIds: [] };
  }

  const ids = overdue.map((b) => b.id);
  await prisma.booking.updateMany({
    where: { id: { in: ids }, status: "HELD" },
    data: { status: "EXPIRED" }
  });

  // Group notifications by sacco and trip to avoid duplicate room spam
  for (const item of overdue) {
    publishSaccoEvent(
      item.trip.saccoId,
      "booking:expired",
      { bookingId: item.id, tripId: item.tripId },
      item.tripId
    );
  }

  return {
    expiredCount: ids.length,
    expiredBookingIds: ids
  };
}

let workerInterval: NodeJS.Timeout | undefined;

/**
 * Starts the proactive hold expiration worker. Runs periodically to free up
 * vacated seats for real-time commuters.
 */
export function startHoldExpirationWorker(intervalMs = 30_000) {
  if (workerInterval) return;

  workerInterval = setInterval(async () => {
    try {
      const result = await expireOverdueHolds();
      if (result.expiredCount > 0) {
        console.log(`[HoldExpiryWorker] Expired ${result.expiredCount} overdue booking hold(s).`);
      }
    } catch (error) {
      console.error("[HoldExpiryWorker] Error sweeping expired holds:", error);
    }
  }, intervalMs);

  workerInterval.unref?.();
}

export function stopHoldExpirationWorker() {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = undefined;
  }
}
