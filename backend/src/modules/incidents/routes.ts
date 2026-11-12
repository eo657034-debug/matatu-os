import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { requireSaccoFeature } from "../auth/entitlements.js";
import { recordAudit } from "../audit/audit.js";
import { publishSaccoEvent } from "../../realtime/socket.js";

const incidentCreateSchema = z.object({
  tripId: z.string().optional(),
  vehicleId: z.string().optional(),
  category: z.enum(["ACCIDENT", "BREAKDOWN", "OVER_SPEEDING", "POLICE_STOPPAGE", "PASSENGER_DISPUTE", "MEDICAL_EMERGENCY", "VEHICLE_DEFECT", "OTHER"]),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("MEDIUM"),
  description: z.string().trim().min(5).max(1000),
  latitude: z.number().finite().gte(-90).lte(90).optional(),
  longitude: z.number().finite().gte(-180).lte(180).optional()
});

const incidentResolveSchema = z.object({
  status: z.enum(["INVESTIGATING", "RESOLVED", "DISMISSED"]),
  resolution: z.string().trim().min(5).max(1000)
});

export const incidentsRouter: Router = Router({ mergeParams: true });

incidentsRouter.get("/", authenticate, requireSaccoMembership, requireSaccoFeature("incidents_crm"), async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const incidents = await prisma.incidentReport.findMany({
      where: { saccoId },
      include: {
        vehicle: { select: { fleetNumber: true, plateNumber: true } },
        reporter: { select: { displayName: true, role: true } },
        trip: { select: { id: true, route: { select: { name: true } } } }
      },
      orderBy: { createdAt: "desc" }
    });

    res.json({ data: incidents });
  } catch (error) {
    next(error);
  }
});

incidentsRouter.post("/", authenticate, requireSaccoMembership, validate(incidentCreateSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and auth are required", "INCIDENT_TARGET_REQUIRED");

    const input = incidentCreateSchema.parse(req.body);

    const { tripId, vehicleId, latitude, longitude, ...incidentData } = input;

    const [trip, vehicle] = await Promise.all([
      tripId ? prisma.trip.findFirst({ where: { id: tripId, saccoId }, select: { id: true } }) : Promise.resolve(null),
      vehicleId ? prisma.vehicle.findFirst({ where: { id: vehicleId, saccoId }, select: { id: true } }) : Promise.resolve(null)
    ]);
    if ((tripId && !trip) || (vehicleId && !vehicle)) {
      throw new HttpError(400, "Incident trip or vehicle does not belong to this SACCO", "INCIDENT_TARGET_INVALID");
    }

    const incident = await prisma.incidentReport.create({
      data: {
        saccoId,
        reporterId: req.auth.userId,
        ...incidentData,
        tripId: tripId ?? null,
        vehicleId: vehicleId ?? null,
        latitude: latitude ?? null,
        longitude: longitude ?? null
      },
      include: {
        vehicle: { select: { fleetNumber: true, plateNumber: true } },
        reporter: { select: { displayName: true, role: true } }
      }
    });

    await recordAudit({
      actorId: req.auth.userId,
      action: "INCIDENT_REPORTED",
      entity: "IncidentReport",
      entityId: incident.id,
      metadata: { saccoId, category: incident.category, severity: incident.severity, tripId: tripId ?? null, vehicleId: vehicleId ?? null }
    });

    publishSaccoEvent(saccoId, "incident:reported", incident, input.tripId);
    res.status(201).json({ data: incident });
  } catch (error) {
    next(error);
  }
});

incidentsRouter.patch("/:incidentId/resolve", authenticate, requireSaccoMembership, requireSaccoFeature("incidents_crm"), requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), validate(incidentResolveSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const incidentId = routeParam(req, "incidentId");
    if (!saccoId || !incidentId) throw new HttpError(400, "SACCO and incident IDs are required", "INCIDENT_ID_REQUIRED");

    const input = incidentResolveSchema.parse(req.body);

    const result = await prisma.incidentReport.updateMany({
      where: { id: incidentId, saccoId },
      data: {
        status: input.status,
        resolution: input.resolution,
        resolvedAt: input.status === "RESOLVED" ? new Date() : null
      }
    });
    if (result.count !== 1) throw new HttpError(404, "Incident not found", "INCIDENT_NOT_FOUND");

    const updated = await prisma.incidentReport.findUniqueOrThrow({ where: { id: incidentId } });

    await recordAudit({
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      action: "INCIDENT_STATUS_CHANGED",
      entity: "IncidentReport",
      entityId: updated.id,
      metadata: { saccoId, status: updated.status, resolution: updated.resolution }
    });

    publishSaccoEvent(saccoId, "incident:updated", updated);
    res.json({ data: updated });
  } catch (error) {
    next(error);
  }
});
