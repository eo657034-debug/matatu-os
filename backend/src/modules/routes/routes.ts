import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";

const routeSchema = z.object({
  name: z.string().trim().min(2).max(120),
  origin: z.string().trim().min(2).max(120),
  destination: z.string().trim().min(2).max(120)
});

const stageSchema = z.object({
  name: z.string().trim().min(2).max(120),
  sequence: z.number().int().positive(),
  latitude: z.number().finite().gte(-90).lte(90).optional(),
  longitude: z.number().finite().gte(-180).lte(180).optional()
});

export const routesRouter: Router = Router({ mergeParams: true });

routesRouter.get("/", authenticate, requireSaccoMembership, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) return res.status(400).json({ error: { code: "SACCO_ID_REQUIRED", message: "SACCO ID is required" } });
    const routes = await prisma.route.findMany({
      where: { saccoId },
      include: { stages: { orderBy: { sequence: "asc" } } },
      orderBy: { name: "asc" }
    });
    res.json({ data: routes });
  } catch (error) {
    next(error);
  }
});

routesRouter.post("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), validate(routeSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) return res.status(400).json({ error: { code: "SACCO_ID_REQUIRED", message: "SACCO ID is required" } });
    const route = await prisma.route.create({ data: { saccoId, ...routeSchema.parse(req.body) } });
    await recordAudit({
      action: "ROUTE_CREATED",
      entity: "Route",
      entityId: route.id,
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      metadata: { saccoId, name: route.name, origin: route.origin, destination: route.destination }
    });
    res.status(201).json({ data: route });
  } catch (error) {
    next(error);
  }
});

routesRouter.post("/:routeId/stages", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), validate(stageSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const routeId = routeParam(req, "routeId");
    if (!saccoId || !routeId) return res.status(400).json({ error: { code: "ROUTE_ID_REQUIRED", message: "SACCO and route IDs are required" } });
    const route = await prisma.route.findFirst({ where: { id: routeId, saccoId }, select: { id: true } });
    if (!route) return res.status(404).json({ error: { code: "ROUTE_NOT_FOUND", message: "Route not found" } });
    const { latitude, longitude, ...stageInput } = stageSchema.parse(req.body);
    const stage = await prisma.stage.create({ data: { routeId, ...stageInput, ...(latitude !== undefined ? { latitude } : {}), ...(longitude !== undefined ? { longitude } : {}) } });
    await recordAudit({
      action: "ROUTE_STAGE_CREATED",
      entity: "Stage",
      entityId: stage.id,
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      metadata: { saccoId, routeId, name: stage.name, sequence: stage.sequence }
    });
    res.status(201).json({ data: stage });
  } catch (error) {
    next(error);
  }
});
