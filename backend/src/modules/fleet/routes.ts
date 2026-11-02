import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";

const vehicleSchema = z.object({
  fleetNumber: z.string().trim().min(1).max(32),
  plateNumber: z.string().trim().min(4).max(16).transform((value) => value.toUpperCase()),
  capacity: z.number().int().min(1).max(120),
  vehicleClass: z.enum(["FOURTEEN_SEATER", "MINIBUS", "BUS", "SHUTTLE"]).default("FOURTEEN_SEATER"),
  modelName: z.string().trim().min(1).max(64).optional()
});

export const fleetRouter: Router = Router({ mergeParams: true });

fleetRouter.get("/", authenticate, requireSaccoMembership, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) return res.status(400).json({ error: { code: "SACCO_ID_REQUIRED", message: "SACCO ID is required" } });
    const vehicles = await prisma.vehicle.findMany({
      where: { saccoId },
      select: {
        id: true,
        fleetNumber: true,
        plateNumber: true,
        capacity: true,
        vehicleClass: true,
        modelName: true,
        active: true,
        assignments: { select: { driverId: true, driver: { select: { user: { select: { displayName: true } } } } } }
      },
      orderBy: { fleetNumber: "asc" }
    });
    res.json({ data: vehicles });
  } catch (error) {
    next(error);
  }
});

fleetRouter.post("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), validate(vehicleSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) return res.status(400).json({ error: { code: "SACCO_ID_REQUIRED", message: "SACCO ID is required" } });
    const input = vehicleSchema.parse(req.body);
    const { modelName, ...rest } = input;
    const vehicle = await prisma.vehicle.create({
      data: {
        saccoId,
        ...rest,
        ...(modelName !== undefined ? { modelName } : {})
      }
    });
    await recordAudit({
      action: "VEHICLE_CREATED",
      entity: "Vehicle",
      entityId: vehicle.id,
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      metadata: { saccoId, fleetNumber: vehicle.fleetNumber, plateNumber: vehicle.plateNumber }
    });
    res.status(201).json({ data: vehicle });
  } catch (error) {
    next(error);
  }
});
