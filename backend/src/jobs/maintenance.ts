import { prisma } from "../db/prisma.js";
import { maintenanceDeleted } from "../observability/metrics.js";

/**
 * Retention cleanup. Only rows that are already useless for authentication or
 * delivery are removed; audit events, payment events, ledger entries and
 * reconciliation evidence are never pruned here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const MAINTENANCE_RETENTION = {
  // Expired or revoked sessions stay long enough to explain a logged-out client.
  sessionDays: 7,
  // Expired step-up grants are useless immediately, but keep a day for support.
  stepUpGrantHours: 24,
  // Durable limiter rows are deleted once their window has fully elapsed.
  lockoutDays: 7,
  // Delivered or permanently failed SMS bodies are kept for a month of tracing.
  outboxDays: 30
} as const;

export interface MaintenanceResult {
  sessions: number;
  stepUpGrants: number;
  rateLimitBuckets: number;
  authLockouts: number;
  outboxMessages: number;
}

export async function runMaintenance(now = new Date()): Promise<MaintenanceResult> {
  const sessionCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.sessionDays * DAY_MS);
  const stepUpCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.stepUpGrantHours * 60 * 60_000);
  const lockoutCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.lockoutDays * DAY_MS);
  const outboxCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.outboxDays * DAY_MS);

  const sessions = await prisma.session.deleteMany({
    where: {
      OR: [
        { expiresAt: { lt: sessionCutoff } },
        { revokedAt: { not: null, lt: sessionCutoff } }
      ]
    }
  });
  const stepUpGrants = await prisma.stepUpGrant.deleteMany({
    where: { expiresAt: { lt: stepUpCutoff } }
  });
  const rateLimitBuckets = await prisma.rateLimitBucket.deleteMany({
    where: { resetAt: { lt: now } }
  });
  const authLockouts = await prisma.authLockout.deleteMany({
    where: {
      OR: [
        { lockedUntil: { not: null, lt: lockoutCutoff } },
        { lockedUntil: null, updatedAt: { lt: lockoutCutoff } }
      ]
    }
  });
  const outboxMessages = await prisma.outboxMessage.deleteMany({
    where: { status: { in: ["SENT", "FAILED"] }, createdAt: { lt: outboxCutoff } }
  });

  const result: MaintenanceResult = {
    sessions: sessions.count,
    stepUpGrants: stepUpGrants.count,
    rateLimitBuckets: rateLimitBuckets.count,
    authLockouts: authLockouts.count,
    outboxMessages: outboxMessages.count
  };

  const deleted: Array<[string, number]> = [
    ["sessions", result.sessions],
    ["step_up_grants", result.stepUpGrants],
    ["rate_limit_buckets", result.rateLimitBuckets],
    ["auth_lockouts", result.authLockouts],
    ["outbox_messages", result.outboxMessages]
  ];
  for (const [table, count] of deleted) {
    if (count > 0) maintenanceDeleted.inc({ table }, count);
  }
  return result;
}
