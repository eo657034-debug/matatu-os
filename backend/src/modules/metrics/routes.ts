import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { dbUp, renderMetrics } from "../../observability/metrics.js";
import { refreshOutboxMetrics } from "../../jobs/outbox.js";

function tokenMatches(presented: string, expected: string): boolean {
  // Hashing first makes the comparison constant-time even when lengths differ.
  const presentedDigest = createHash("sha256").update(presented).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(presentedDigest, expectedDigest);
}

export const metricsRouter: Router = Router();

metricsRouter.get("/", async (req, res, next) => {
  try {
    const expected = env.METRICS_TOKEN;
    // Fail closed: with no token configured the endpoint does not exist, so a
    // deployment can never expose process and database metrics by accident.
    if (!expected) {
      res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
      return;
    }

    const header = req.header("authorization") ?? "";
    const presented = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? "";
    if (!presented || !tokenMatches(presented, expected)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="metrics"');
      res.status(401).json({ error: { code: "METRICS_UNAUTHORIZED", message: "A valid metrics bearer token is required" } });
      return;
    }

    try {
      await prisma.$queryRaw`SELECT 1`;
      dbUp.set(1);
    } catch {
      dbUp.set(0);
    }

    await refreshOutboxMetrics();

    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(renderMetrics());
  } catch (error) {
    next(error);
  }
});
