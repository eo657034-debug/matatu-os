import { createHash, randomUUID } from "node:crypto";
import type { Options, Store } from "express-rate-limit";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";

// Expired buckets are only useful for the audit trail; keep them for a short
// grace period so an in-flight request still finds its counter, then sweep.
const EXPIRED_GRACE_MS = 60_000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

function keyDigest(scope: string, key: string): string {
  return createHash("sha256").update(`${scope}:${key}`).digest("hex");
}

/**
 * Deployed instances share one counter per limiter so a second API process
 * cannot hand out a second budget. Local dev and test runs use a per-process
 * scope: they are single-instance and repeated test suites must not exhaust a
 * budget that persists in the development database.
 */
export function limiterScope(name: string): string {
  return env.NODE_ENV === "production" || env.NODE_ENV === "staging" ? name : `${name}:${process.pid}`;
}

export interface PrismaRateLimitStoreOptions {
  /**
   * Limiter name. Two limiters must never share a scope: the store is keyed by
   * scope so counters on the same route cannot bleed into one another.
   */
  scope: string;
  cleanupIntervalMs?: number;
}

/**
 * Durable express-rate-limit store. Counters live in Postgres, so a restart,
 * a second API instance, or a blue/green deploy cannot reset a client's budget.
 * Keys are hashed before they are stored: IP addresses never sit in the table.
 */
export function createPrismaRateLimitStore(options: PrismaRateLimitStoreOptions): Store {
  const { scope } = options;
  let windowMs = 60_000;

  const cleanupTimer = setInterval(() => {
    void prisma.rateLimitBucket
      .deleteMany({ where: { resetAt: { lt: new Date(Date.now() - EXPIRED_GRACE_MS) } } })
      .catch(() => undefined);
  }, options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();

  return {
    prefix: `${scope}:`,
    localKeys: false,
    init(limiterOptions: Options) {
      windowMs = limiterOptions.windowMs;
    },
    async increment(key: string) {
      const now = new Date();
      const resetAt = new Date(now.getTime() + windowMs);
      const rows = await prisma.$queryRaw<Array<{ hits: number; resetAt: Date }>>`
        INSERT INTO "RateLimitBucket" ("id", "scope", "keyHash", "hits", "resetAt", "updatedAt")
        VALUES (${randomUUID()}, ${scope}, ${keyDigest(scope, key)}, 1, ${resetAt}, ${now})
        ON CONFLICT ("scope", "keyHash") DO UPDATE SET
          "hits" = CASE WHEN "RateLimitBucket"."resetAt" <= ${now} THEN 1 ELSE "RateLimitBucket"."hits" + 1 END,
          "resetAt" = CASE WHEN "RateLimitBucket"."resetAt" <= ${now} THEN ${resetAt} ELSE "RateLimitBucket"."resetAt" END,
          "updatedAt" = ${now}
        RETURNING "hits", "resetAt"
      `;
      const bucket = rows[0];
      if (!bucket) throw new Error("Rate-limit bucket was not written");
      return { totalHits: bucket.hits, resetTime: bucket.resetAt };
    },
    async decrement(key: string) {
      await prisma.$executeRaw`
        UPDATE "RateLimitBucket"
        SET "hits" = GREATEST("hits" - 1, 0), "updatedAt" = ${new Date()}
        WHERE "scope" = ${scope} AND "keyHash" = ${keyDigest(scope, key)}
      `;
    },
    async resetKey(key: string) {
      await prisma.rateLimitBucket.deleteMany({ where: { scope, keyHash: keyDigest(scope, key) } });
    },
    async resetAll() {
      await prisma.rateLimitBucket.deleteMany({ where: { scope } });
    },
    async get(key: string) {
      const bucket = await prisma.rateLimitBucket.findUnique({
        where: { scope_keyHash: { scope, keyHash: keyDigest(scope, key) } },
        select: { hits: true, resetAt: true }
      });
      if (!bucket || bucket.resetAt <= new Date()) return undefined;
      return { totalHits: bucket.hits, resetTime: bucket.resetAt };
    },
    shutdown() {
      clearInterval(cleanupTimer);
    }
  };
}
