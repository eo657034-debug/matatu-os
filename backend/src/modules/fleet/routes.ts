import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";
import { publishSaccoEvent } from "../../realtime/socket.js";
import { captureFleetPeak } from "../billing/fleetPeak.js";

const MANAGER_ROLES = ["CREATOR", "SACCO_ADMIN", "DISPATCHER"] as const;
const CREW_ROLES = ["DRIVER", "RELIEF_DRIVER", "CONDUCTOR", "TURNBOY", "INSPECTOR"] as const;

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
    // The plan price follows the fleet high-water mark; a failed snapshot must
    // not undo a vehicle that already exists, so it is best-effort here.
    await captureFleetPeak(saccoId).catch(() => undefined);
    res.status(201).json({ data: vehicle });
  } catch (error) {
    next(error);
  }
});

const driverAssignmentSchema = z.object({ driverId: z.string().trim().min(1).max(64) });

async function loadVehicleAndDriver(saccoId: string, vehicleId: string, driverId: string) {
  const [vehicle, driver] = await Promise.all([
    prisma.vehicle.findFirst({ where: { id: vehicleId, saccoId }, select: { id: true } }),
    prisma.driver.findUnique({
      where: { id: driverId },
      select: { id: true, user: { select: { role: true, memberships: { where: { saccoId }, select: { status: true } } } } }
    })
  ]);
  if (!vehicle) throw new HttpError(404, "Vehicle not found in this SACCO", "VEHICLE_NOT_FOUND");
  if (!driver || !["DRIVER", "RELIEF_DRIVER"].includes(driver.user.role) || driver.user.memberships[0]?.status !== "ACTIVE") {
    throw new HttpError(404, "Active driver not found in this SACCO", "DRIVER_NOT_FOUND");
  }
  return { vehicle, driver };
}

fleetRouter.post("/:vehicleId/drivers", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), validate(driverAssignmentSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const vehicleId = routeParam(req, "vehicleId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    if (!vehicleId) throw new HttpError(400, "Vehicle ID is required", "VEHICLE_ID_REQUIRED");
    const { driverId } = driverAssignmentSchema.parse(req.body);

    await loadVehicleAndDriver(saccoId, vehicleId, driverId);
    await prisma.vehicleDriver.upsert({
      where: { vehicleId_driverId: { vehicleId, driverId } },
      update: {},
      create: { vehicleId, driverId }
    });
    await recordAudit({
      action: "DRIVER_ASSIGNED",
      entity: "Vehicle",
      entityId: vehicleId,
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      metadata: { saccoId, driverId }
    });
    res.status(201).json({ data: { vehicleId, driverId } });
  } catch (error) {
    next(error);
  }
});

fleetRouter.delete("/:vehicleId/drivers/:driverId", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const vehicleId = routeParam(req, "vehicleId");
    const driverId = routeParam(req, "driverId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    if (!vehicleId || !driverId) throw new HttpError(400, "Vehicle and driver IDs are required", "DRIVER_ASSIGNMENT_INVALID");

    const removed = await prisma.vehicleDriver.deleteMany({ where: { vehicleId, driverId, vehicle: { saccoId } } });
    if (removed.count === 0) throw new HttpError(404, "That driver is not assigned to this vehicle", "DRIVER_ASSIGNMENT_NOT_FOUND");

    await recordAudit({
      action: "DRIVER_UNASSIGNED",
      entity: "Vehicle",
      entityId: vehicleId,
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      metadata: { saccoId, driverId }
    });
    res.json({ data: { vehicleId, driverId } });
  } catch (error) {
    next(error);
  }
});

const checkItemSchema = z.object({
  key: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  ok: z.boolean(),
  note: z.string().trim().max(240).optional()
});

const vehicleCheckSchema = z.object({
  tripId: z.string().trim().min(1).max(64).optional(),
  odometerKm: z.number().int().min(0).max(5_000_000).optional(),
  items: z.array(checkItemSchema).min(1).max(30),
  defects: z.string().trim().max(1000).optional(),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional()
});

const serviceSchema = z.object({
  type: z.enum(["SERVICE", "REPAIR", "TYRES", "INSURANCE", "INSPECTION", "OTHER"]),
  description: z.string().trim().min(5).max(500),
  costMinor: z.number().int().min(0).max(100_000_000).optional(),
  currency: z.string().trim().length(3).transform((value) => value.toUpperCase()).default("KES"),
  odometerKm: z.number().int().min(0).max(5_000_000).optional(),
  servicedAt: z.coerce.date().default(() => new Date()),
  nextServiceAt: z.coerce.date().optional(),
  nextServiceKm: z.number().int().min(0).max(5_000_000).optional()
});

interface VehicleCheckRow {
  id: string;
  saccoId: string;
  vehicleId: string;
  tripId: string | null;
  odometerKm: number | null;
  items: unknown;
  defects: string | null;
  severity: string | null;
  incidentId: string | null;
  createdAt: Date;
  vehicle: { fleetNumber: string; plateNumber: string };
  trip: { route: { name: string } } | null;
  reporter: { displayName: string; role: string };
}

const checkInclude = {
  vehicle: { select: { fleetNumber: true, plateNumber: true } },
  trip: { select: { route: { select: { name: true } } } },
  reporter: { select: { displayName: true, role: true } }
} as const;

function toCheckSummary(row: VehicleCheckRow) {
  const items = Array.isArray(row.items)
    ? (row.items as Array<Record<string, unknown>>)
        .filter((item) => typeof item?.key === "string" && typeof item?.label === "string")
        .map((item) => ({
          key: String(item.key),
          label: String(item.label),
          ok: item.ok === true,
          note: typeof item.note === "string" ? item.note : null
        }))
    : [];
  return {
    id: row.id,
    saccoId: row.saccoId,
    vehicleId: row.vehicleId,
    tripId: row.tripId,
    fleetNumber: row.vehicle.fleetNumber,
    plateNumber: row.vehicle.plateNumber,
    tripRouteName: row.trip?.route.name ?? null,
    reporterName: row.reporter.displayName,
    reporterRole: row.reporter.role,
    odometerKm: row.odometerKm,
    items,
    defects: row.defects,
    severity: row.severity,
    incidentId: row.incidentId,
    createdAt: row.createdAt.toISOString()
  };
}

/** Pre-trip inspection history for the SACCO, optionally narrowed to one vehicle. */
fleetRouter.get("/checks", authenticate, requireSaccoMembership, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const vehicleId = typeof req.query.vehicleId === "string" && req.query.vehicleId.trim() ? req.query.vehicleId.trim() : null;
    const limitRaw = Number.parseInt(String(req.query.limit ?? "30"), 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 30;

    const checks = await prisma.vehicleCheck.findMany({
      where: { saccoId, ...(vehicleId ? { vehicleId } : {}) },
      include: checkInclude,
      orderBy: { createdAt: "desc" },
      take: limit
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: checks.map(toCheckSummary) });
  } catch (error) {
    next(error);
  }
});

/**
 * Crew pre-trip inspection. A failed item or written defect opens a
 * VEHICLE_DEFECT incident so the report lands in the manager's incident queue.
 */
fleetRouter.post("/:vehicleId/checks", authenticate, requireSaccoMembership, requireRoles(...MANAGER_ROLES, ...CREW_ROLES), validate(vehicleCheckSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const vehicleId = routeParam(req, "vehicleId");
    if (!saccoId || !vehicleId || !req.auth) throw new HttpError(400, "SACCO, vehicle and authentication are required", "VEHICLE_CHECK_TARGET_REQUIRED");
    const input = vehicleCheckSchema.parse(req.body);

    const vehicle = await prisma.vehicle.findFirst({
      where: { id: vehicleId, saccoId },
      select: { id: true, fleetNumber: true, plateNumber: true, odometerKm: true }
    });
    if (!vehicle) throw new HttpError(404, "Vehicle not found in this SACCO", "VEHICLE_NOT_FOUND");

    const trip = input.tripId
      ? await prisma.trip.findFirst({ where: { id: input.tripId, saccoId, vehicleId }, select: { id: true, route: { select: { name: true } } } })
      : null;
    if (input.tripId && !trip) throw new HttpError(400, "Trip is not an open trip for this vehicle in this SACCO", "VEHICLE_CHECK_TRIP_INVALID");

    const reporter = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { displayName: true, role: true } });
    if (!reporter) throw new HttpError(401, "Authenticated user was not found", "AUTH_USER_MISSING");

    const failed = input.items.filter((item) => !item.ok);
    const defects = input.defects?.trim() ? input.defects.trim() : null;
    const needsIncident = failed.length > 0 || Boolean(defects);
    const severity = input.severity ?? "MEDIUM";
    const summaryText = [failed.length > 0 ? `Failed: ${failed.map((item) => item.label).join(", ")}` : null, defects]
      .filter((part): part is string => Boolean(part))
      .join(". ");
    const description = `Pre-trip inspection · ${vehicle.plateNumber}. ${summaryText}`.slice(0, 1000);

    const created = await prisma.$transaction(async (tx) => {
      let incidentId: string | null = null;
      if (needsIncident) {
        const incident = await tx.incidentReport.create({
          data: {
            saccoId,
            vehicleId,
            tripId: trip?.id ?? null,
            reporterId: req.auth!.userId,
            category: "VEHICLE_DEFECT",
            severity,
            description
          }
        });
        incidentId = incident.id;
      }
      const check = await tx.vehicleCheck.create({
        data: {
          saccoId,
          vehicleId,
          tripId: trip?.id ?? null,
          reporterId: req.auth!.userId,
          odometerKm: input.odometerKm ?? null,
          items: input.items.map((item) => ({ key: item.key, label: item.label, ok: item.ok, note: item.note ?? null })),
          defects,
          severity: needsIncident ? severity : null,
          incidentId
        }
      });
      if (input.odometerKm !== undefined && input.odometerKm > (vehicle.odometerKm ?? 0)) {
        await tx.vehicle.update({ where: { id: vehicleId }, data: { odometerKm: input.odometerKm } });
      }
      return { check, incidentId };
    });

    await recordAudit({
      actorId: req.auth.userId,
      action: "VEHICLE_CHECK_RECORDED",
      entity: "Vehicle",
      entityId: vehicleId,
      metadata: {
        saccoId,
        checkId: created.check.id,
        tripId: trip?.id ?? null,
        failedItems: failed.map((item) => item.key),
        hasDefects: Boolean(defects),
        incidentId: created.incidentId,
        actorRole: req.auth.role
      }
    });

    if (created.incidentId) {
      const incident = await prisma.incidentReport.findUnique({
        where: { id: created.incidentId },
        include: {
          vehicle: { select: { fleetNumber: true, plateNumber: true } },
          reporter: { select: { displayName: true, role: true } }
        }
      });
      if (incident) publishSaccoEvent(saccoId, "incident:reported", incident, trip?.id);
    }

    res.status(201).json({
      data: toCheckSummary({
        ...created.check,
        vehicle: { fleetNumber: vehicle.fleetNumber, plateNumber: vehicle.plateNumber },
        trip: trip ? { route: { name: trip.route.name } } : null,
        reporter
      })
    });
  } catch (error) {
    next(error);
  }
});

/** Vehicle care board: service status, open defects, recent inspections and services. */
fleetRouter.get("/maintenance", authenticate, requireSaccoMembership, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and authentication are required", "SACCO_ID_REQUIRED");
    const canSeeCost = (MANAGER_ROLES as readonly string[]).includes(req.auth.role);

    const [vehicles, openDefects, recentChecks, recentServices] = await Promise.all([
      prisma.vehicle.findMany({
        where: { saccoId },
        select: {
          id: true,
          fleetNumber: true,
          plateNumber: true,
          active: true,
          odometerKm: true,
          lastServiceAt: true,
          serviceDueAt: true,
          serviceDueKm: true,
          incidents: {
            where: { category: "VEHICLE_DEFECT", status: { in: ["REPORTED", "INVESTIGATING"] } },
            select: { id: true }
          }
        },
        orderBy: { fleetNumber: "asc" }
      }),
      prisma.incidentReport.findMany({
        where: { saccoId, category: "VEHICLE_DEFECT", status: { in: ["REPORTED", "INVESTIGATING"] } },
        select: {
          id: true,
          vehicleId: true,
          severity: true,
          status: true,
          description: true,
          createdAt: true,
          vehicle: { select: { fleetNumber: true, plateNumber: true } }
        },
        orderBy: { createdAt: "desc" },
        take: 50
      }),
      prisma.vehicleCheck.findMany({ where: { saccoId }, include: checkInclude, orderBy: { createdAt: "desc" }, take: 20 }),
      prisma.vehicleServiceRecord.findMany({
        where: { saccoId },
        include: {
          vehicle: { select: { fleetNumber: true, plateNumber: true } },
          recordedBy: { select: { displayName: true } }
        },
        orderBy: { servicedAt: "desc" },
        take: 25
      })
    ]);

    res.setHeader("Cache-Control", "no-store");
    res.json({
      data: {
        generatedAt: new Date().toISOString(),
        vehicles: vehicles.map((vehicle) => ({
          id: vehicle.id,
          fleetNumber: vehicle.fleetNumber,
          plateNumber: vehicle.plateNumber,
          active: vehicle.active,
          odometerKm: vehicle.odometerKm,
          lastServiceAt: vehicle.lastServiceAt?.toISOString() ?? null,
          serviceDueAt: vehicle.serviceDueAt?.toISOString() ?? null,
          serviceDueKm: vehicle.serviceDueKm,
          openDefects: vehicle.incidents.length
        })),
        openDefects: openDefects.map((incident) => ({
          id: incident.id,
          vehicleId: incident.vehicleId,
          fleetNumber: incident.vehicle?.fleetNumber ?? null,
          plateNumber: incident.vehicle?.plateNumber ?? null,
          severity: incident.severity,
          status: incident.status,
          description: incident.description,
          createdAt: incident.createdAt.toISOString()
        })),
        recentChecks: recentChecks.map(toCheckSummary),
        recentServices: recentServices.map((record) => ({
          id: record.id,
          vehicleId: record.vehicleId,
          fleetNumber: record.vehicle.fleetNumber,
          plateNumber: record.vehicle.plateNumber,
          type: record.type,
          description: record.description,
          costMinor: canSeeCost ? record.costMinor : null,
          currency: record.currency,
          odometerKm: record.odometerKm,
          servicedAt: record.servicedAt.toISOString(),
          recordedByName: record.recordedBy?.displayName ?? null,
          createdAt: record.createdAt.toISOString()
        }))
      }
    });
  } catch (error) {
    next(error);
  }
});

/** Managers log service/repair history; this is the vehicle's maintenance record. */
fleetRouter.post("/:vehicleId/maintenance", authenticate, requireSaccoMembership, requireRoles(...MANAGER_ROLES), validate(serviceSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const vehicleId = routeParam(req, "vehicleId");
    if (!saccoId || !vehicleId || !req.auth) throw new HttpError(400, "SACCO, vehicle and authentication are required", "VEHICLE_SERVICE_TARGET_REQUIRED");
    const input = serviceSchema.parse(req.body);

    const vehicle = await prisma.vehicle.findFirst({ where: { id: vehicleId, saccoId }, select: { id: true, odometerKm: true } });
    if (!vehicle) throw new HttpError(404, "Vehicle not found in this SACCO", "VEHICLE_NOT_FOUND");

    const record = await prisma.$transaction(async (tx) => {
      const created = await tx.vehicleServiceRecord.create({
        data: {
          saccoId,
          vehicleId,
          type: input.type,
          description: input.description,
          costMinor: input.costMinor ?? null,
          currency: input.currency,
          odometerKm: input.odometerKm ?? null,
          servicedAt: input.servicedAt,
          recordedById: req.auth!.userId
        }
      });
      const odometerKm = input.odometerKm !== undefined ? Math.max(input.odometerKm, vehicle.odometerKm ?? 0) : undefined;
      await tx.vehicle.update({
        where: { id: vehicleId },
        data: {
          lastServiceAt: created.servicedAt,
          ...(odometerKm !== undefined ? { odometerKm } : {}),
          ...(input.nextServiceAt ? { serviceDueAt: input.nextServiceAt } : {}),
          ...(input.nextServiceKm !== undefined ? { serviceDueKm: input.nextServiceKm } : {})
        }
      });
      return created;
    });

    await recordAudit({
      actorId: req.auth.userId,
      action: "VEHICLE_SERVICE_RECORDED",
      entity: "Vehicle",
      entityId: vehicleId,
      metadata: { saccoId, serviceRecordId: record.id, type: record.type, servicedAt: record.servicedAt.toISOString() }
    });

    res.status(201).json({ data: record });
  } catch (error) {
    next(error);
  }
});
