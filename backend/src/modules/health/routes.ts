import { Router } from "express";
import { prisma } from "../../db/prisma.js";

export const healthRouter: Router = Router();

healthRouter.get("/live", (_req, res) => {
  res.json({ status: "ok", service: "matatu-api", timestamp: new Date().toISOString() });
});

healthRouter.get("/ready", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ready", checks: { api: "ok", database: "ok" }, timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: "not_ready", checks: { api: "ok", database: "unavailable" }, timestamp: new Date().toISOString() });
  }
});
