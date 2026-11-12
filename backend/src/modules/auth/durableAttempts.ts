import { createHash } from "node:crypto";
import { prisma } from "../../db/prisma.js";
import { LOGIN_LOCKOUT_MS, MAX_FAILED_LOGIN_ATTEMPTS } from "./loginAttempts.js";

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const LOCKOUT_RETENTION_MS = 24 * 60 * 60 * 1000;

let lastSweepAt = 0;

async function sweepStaleLockouts(now: number): Promise<void> {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  await prisma.authLockout.deleteMany({ where: { updatedAt: { lt: new Date(now - LOCKOUT_RETENTION_MS) } } });
}

/**
 * Postgres-backed replacement for the in-memory lockout map. Failed attempts
 * survive restarts and are shared by every API instance, so horizontal scaling
 * cannot multiply the number of guesses available to an attacker. Keys are
 * hashed: neither IP addresses nor phone numbers are stored in the clear.
 */
export class DurableLoginAttemptTracker {
  constructor(
    private readonly scope: string,
    private readonly maxFailures = MAX_FAILED_LOGIN_ATTEMPTS,
    private readonly lockoutMs = LOGIN_LOCKOUT_MS
  ) {}

  private digest(key: string): string {
    return createHash("sha256").update(`${this.scope}:${key}`).digest("hex");
  }

  async isLocked(key: string, now = Date.now()): Promise<boolean> {
    const row = await prisma.authLockout.findUnique({
      where: { scope_keyHash: { scope: this.scope, keyHash: this.digest(key) } },
      select: { lockedUntil: true }
    });
    return row?.lockedUntil !== null && row?.lockedUntil !== undefined && row.lockedUntil.getTime() > now;
  }

  async recordFailure(key: string, now = Date.now()): Promise<void> {
    const keyHash = this.digest(key);
    await prisma.$transaction(async (tx) => {
      // The row lock serialises concurrent failures for the same key so the
      // threshold cannot be under-counted by parallel requests.
      const rows = await tx.$queryRaw<Array<{ failures: number; lockedUntil: Date | null; updatedAt: Date }>>`
        SELECT "failures", "lockedUntil", "updatedAt" FROM "AuthLockout"
        WHERE "scope" = ${this.scope} AND "keyHash" = ${keyHash}
        FOR UPDATE
      `;
      const current = rows[0];
      const lockedUntilMs = current?.lockedUntil?.getTime() ?? null;

      // Once locked, further failures change nothing; a lockout is never extended.
      if (lockedUntilMs !== null && lockedUntilMs > now) return;

      const expiredLock = lockedUntilMs !== null;
      const staleFailures = current === undefined || now - current.updatedAt.getTime() >= this.lockoutMs;
      const failures = expiredLock || staleFailures ? 1 : current.failures + 1;
      const lockedUntil = failures >= this.maxFailures ? new Date(now + this.lockoutMs) : null;

      await tx.authLockout.upsert({
        where: { scope_keyHash: { scope: this.scope, keyHash } },
        create: { scope: this.scope, keyHash, failures, lockedUntil },
        update: { failures, lockedUntil, updatedAt: new Date(now) }
      });
    });

    void sweepStaleLockouts(now).catch(() => undefined);
  }

  async clear(key: string): Promise<void> {
    await prisma.authLockout.deleteMany({ where: { scope: this.scope, keyHash: this.digest(key) } });
  }
}
