import { startHoldExpirationWorker, stopHoldExpirationWorker } from "../modules/bookings/expirationWorker.js";
import { cancelStaleSubscriptionOrders, expireLapsedSubscriptions } from "../modules/billing/expiry.js";
import { captureAllFleetPeaks } from "../modules/billing/fleetPeak.js";
import { jobsLastSuccessTimestamp, jobsRunsTotal } from "../observability/metrics.js";
import { runMaintenance } from "./maintenance.js";
import { startOutboxWorker, stopOutboxWorker } from "./outbox.js";
import { closeStalePendingPayments, flagStaleSubmittedPayouts } from "./sweeps.js";

export const SETTLEMENT_SWEEP_INTERVAL_MS = 5 * 60_000;
export const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60_000;
export const SUBSCRIPTION_SWEEP_INTERVAL_MS = 15 * 60_000;
export const FLEET_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60_000;

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return "JOB_ERROR";
}

async function runJob(job: string, task: () => Promise<string>): Promise<void> {
  try {
    const detail = await task();
    jobsRunsTotal.inc({ job, outcome: "success" });
    jobsLastSuccessTimestamp.set(Math.round(Date.now() / 1000), { job });
    if (detail) console.log(`[Jobs] ${job}: ${detail}`);
  } catch (error) {
    jobsRunsTotal.inc({ job, outcome: "error" });
    console.error(`[Jobs] ${job} failed (${errorCode(error)}).`);
  }
}

export async function runSettlementSweep(now = new Date()): Promise<void> {
  await runJob("settlement_sweep", async () => {
    const payments = await closeStalePendingPayments(now);
    const payouts = await flagStaleSubmittedPayouts(now);
    return payments.closed === 0 && payments.reconciliation === 0 && payouts.flagged === 0
      ? ""
      : `closed ${payments.closed} stale payment(s), flagged ${payments.reconciliation} for reconciliation, ${payouts.flagged} payout(s)`;
  });
}

export async function runMaintenanceJob(now = new Date()): Promise<void> {
  await runJob("maintenance", async () => {
    const result = await runMaintenance(now);
    return Object.values(result).some((count) => count > 0) ? JSON.stringify(result) : "";
  });
}

export async function runSubscriptionSweep(now = new Date()): Promise<void> {
  await runJob("subscription_sweep", async () => {
    const expired = await expireLapsedSubscriptions(now);
    const stale = await cancelStaleSubscriptionOrders(now);
    return expired.expired || expired.downgraded || stale.cancelled || stale.reconciliation
      ? `${expired.expired} subscription(s) expired, ${expired.downgraded} SACCO(s) downgraded, ${stale.cancelled} stale order(s) closed, ${stale.reconciliation} flagged for reconciliation`
      : "";
  });
}

export async function runFleetSnapshotJob(now = new Date()): Promise<void> {
  await runJob("fleet_snapshot", async () => {
    const captured = await captureAllFleetPeaks(now);
    return captured > 0 ? `${captured} SACCO fleet snapshot(s)` : "";
  });
}

let settlementTimer: NodeJS.Timeout | undefined;
let maintenanceTimer: NodeJS.Timeout | undefined;
let subscriptionTimer: NodeJS.Timeout | undefined;
let fleetSnapshotTimer: NodeJS.Timeout | undefined;
let settlementRunning = false;
let maintenanceRunning = false;
let subscriptionRunning = false;
let fleetSnapshotRunning = false;

export function startSettlementSweepWorker(intervalMs = SETTLEMENT_SWEEP_INTERVAL_MS) {
  if (settlementTimer) return;
  const tick = async () => {
    if (settlementRunning) return;
    settlementRunning = true;
    try {
      await runSettlementSweep();
    } finally {
      settlementRunning = false;
    }
  };
  void tick();
  settlementTimer = setInterval(() => void tick(), intervalMs);
  settlementTimer.unref?.();
}

export function startMaintenanceWorker(intervalMs = MAINTENANCE_INTERVAL_MS) {
  if (maintenanceTimer) return;
  const tick = async () => {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    try {
      await runMaintenanceJob();
    } finally {
      maintenanceRunning = false;
    }
  };
  void tick();
  maintenanceTimer = setInterval(() => void tick(), intervalMs);
  maintenanceTimer.unref?.();
}

export function stopSettlementSweepWorker() {
  if (settlementTimer) {
    clearInterval(settlementTimer);
    settlementTimer = undefined;
  }
}

export function startSubscriptionSweepWorker(intervalMs = SUBSCRIPTION_SWEEP_INTERVAL_MS) {
  if (subscriptionTimer) return;
  const tick = async () => {
    if (subscriptionRunning) return;
    subscriptionRunning = true;
    try {
      await runSubscriptionSweep();
    } finally {
      subscriptionRunning = false;
    }
  };
  void tick();
  subscriptionTimer = setInterval(() => void tick(), intervalMs);
  subscriptionTimer.unref?.();
}

export function startFleetSnapshotWorker(intervalMs = FLEET_SNAPSHOT_INTERVAL_MS) {
  if (fleetSnapshotTimer) return;
  const tick = async () => {
    if (fleetSnapshotRunning) return;
    fleetSnapshotRunning = true;
    try {
      await runFleetSnapshotJob();
    } finally {
      fleetSnapshotRunning = false;
    }
  };
  void tick();
  fleetSnapshotTimer = setInterval(() => void tick(), intervalMs);
  fleetSnapshotTimer.unref?.();
}

export function stopSubscriptionSweepWorker() {
  if (subscriptionTimer) {
    clearInterval(subscriptionTimer);
    subscriptionTimer = undefined;
  }
}

export function stopFleetSnapshotWorker() {
  if (fleetSnapshotTimer) {
    clearInterval(fleetSnapshotTimer);
    fleetSnapshotTimer = undefined;
  }
}

export function stopMaintenanceWorker() {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = undefined;
  }
}

/** Starts every in-process worker the API needs: holds, SMS delivery, sweeps, retention. */
export function startBackgroundJobs() {
  startHoldExpirationWorker();
  startOutboxWorker();
  startSettlementSweepWorker();
  startMaintenanceWorker();
  startSubscriptionSweepWorker();
  startFleetSnapshotWorker();
}

export function stopBackgroundJobs() {
  stopHoldExpirationWorker();
  stopOutboxWorker();
  stopSettlementSweepWorker();
  stopMaintenanceWorker();
  stopSubscriptionSweepWorker();
  stopFleetSnapshotWorker();
}
