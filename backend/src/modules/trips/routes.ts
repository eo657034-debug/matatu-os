import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { recordAudit } from "../audit/audit.js";
import { publishSaccoEvent } from "../../realtime/socket.js";

const createTripSchema = z.object({
  routeId: z.string().min(1),
  vehicleId: z.string().min(1),
  driverId: z.string().min(1),
  scheduledAt: z.coerce.date()
});

const statusSchema = z.object({ status: z.enum(["BOARDING", "IN_TRANSIT", "COMPLETED", "CANCELLED"]) });
const transitions: Record<string, string[]> = {
  SCHEDULED: ["BOARDING", "CANCELLED"],
  BOARDING: ["IN_TRANSIT", "CANCELLED"],
  IN_TRANSIT: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: []
};

export const tripsRouter: Router = Router({ mergeParams: true });

tripsRouter.get("/", authenticate, requireSaccoMembership, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const trips = await prisma.trip.findMany({
      where: { saccoId, ...(req.auth?.role === "DRIVER" ? { driver: { userId: req.auth.userId } } : {}) },
      include: { route: true, vehicle: true, driver: { include: { user: { select: { displayName: true } } } } },
      orderBy: { scheduledAt: "asc" }
    });
    res.json({ data: trips });
  } catch (error) {
    next(error);
  }
});

tripsRouter.post("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), validate(createTripSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const input = createTripSchema.parse(req.body);
    const [route, vehicle, driver, assignment] = await prisma.$transaction([
      prisma.route.findFirst({ where: { id: input.routeId, saccoId, active: true }, select: { id: true } }),
      prisma.vehicle.findFirst({ where: { id: input.vehicleId, saccoId, active: true }, select: { id: true } }),
      prisma.driver.findUnique({ where: { id: input.driverId }, select: { id: true } }),
      prisma.vehicleDriver.findUnique({ where: { vehicleId_driverId: { vehicleId: input.vehicleId, driverId: input.driverId } }, select: { vehicleId: true } })
    ]);
    if (!route || !vehicle || !driver || !assignment) throw new HttpError(400, "Route, vehicle, and driver assignment must be valid for this SACCO", "TRIP_ASSIGNMENT_INVALID");
    const trip = await prisma.trip.create({ data: { saccoId, ...input } });
    await recordAudit({
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      action: "TRIP_CREATED",
      entity: "Trip",
      entityId: trip.id,
      metadata: { saccoId, routeId: trip.routeId, vehicleId: trip.vehicleId, driverId: trip.driverId, scheduledAt: trip.scheduledAt.toISOString() }
    });
    res.status(201).json({ data: trip });
  } catch (error) {
    next(error);
  }
});

tripsRouter.patch("/:tripId/status", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "DRIVER"), validate(statusSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRIP_ID_REQUIRED");
    const trip = await prisma.trip.findFirst({ where: { id: tripId, saccoId } });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    if (req.auth?.role === "DRIVER") {
      const driver = await prisma.driver.findUnique({ where: { userId: req.auth.userId }, select: { id: true } });
      if (!driver || driver.id !== trip.driverId) throw new HttpError(403, "Driver is not assigned to this trip", "TRIP_DRIVER_MISMATCH");
    }
    const { status } = statusSchema.parse(req.body);
    if (!transitions[trip.status]?.includes(status)) throw new HttpError(409, `Trip cannot transition from ${trip.status} to ${status}`, "TRIP_TRANSITION_INVALID");
    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { status, startedAt: status === "IN_TRANSIT" ? new Date() : trip.startedAt, completedAt: status === "COMPLETED" ? new Date() : trip.completedAt } });
    await recordAudit({
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      action: "TRIP_STATUS_CHANGED",
      entity: "Trip",
      entityId: updated.id,
      metadata: { saccoId, from: trip.status, to: updated.status, actorRole: req.auth?.role ?? null }
    });
    publishSaccoEvent(String(saccoId), "trip:status", { tripId: trip.id, status: updated.status, updatedAt: new Date().toISOString() }, trip.id);
    res.json({ data: updated });
  } catch (error) {
    next(error);
  }
});

/**
 * Manifest endpoint (NTSA passenger compliance & stage clearance)
 * Returns the list of confirmed passengers, boarding/alighting stages, and references.
 */
tripsRouter.get("/:tripId/manifest", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "DRIVER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRIP_ID_REQUIRED");

    const trip = await prisma.trip.findFirst({
      where: { id: tripId, saccoId },
      include: {
        route: { include: { stages: { orderBy: { sequence: "asc" } } } },
        vehicle: true,
        driver: { include: { user: { select: { displayName: true, phone: true } } } },
        bookings: {
          where: { status: "CONFIRMED" },
          include: {
            passenger: { select: { id: true, displayName: true, phone: true } }
          },
          orderBy: { createdAt: "asc" }
        }
      }
    });

    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");

    const stagesById = new Map(trip.route.stages.map((s) => [s.id, s.name]));

    const passengers = trip.bookings.map((booking) => ({
      bookingReference: booking.reference,
      passengerName: booking.passenger.displayName,
      passengerPhone: booking.passenger.phone,
      seats: booking.seats,
      fromStage: booking.fromStageId ? (stagesById.get(booking.fromStageId) ?? "Unknown") : trip.route.origin,
      toStage: booking.toStageId ? (stagesById.get(booking.toStageId) ?? "Unknown") : trip.route.destination,
      source: booking.source,
      fareAmountMinor: booking.fareAmountMinor,
      currency: booking.currency,
      confirmedAt: booking.confirmedAt?.toISOString() ?? null
    }));

    const totalSeatsBooked = passengers.reduce((sum, p) => sum + p.seats, 0);
    const totalCollectedMinor = passengers.reduce((sum, p) => sum + (p.fareAmountMinor ?? 0), 0);
    const currencies = [...new Set(passengers.map((p) => p.currency).filter(Boolean))];

    res.json({
      data: {
        manifestGeneratedAt: new Date().toISOString(),
        tripId: trip.id,
        status: trip.status,
        scheduledAt: trip.scheduledAt.toISOString(),
        route: {
          id: trip.route.id,
          name: trip.route.name,
          origin: trip.route.origin,
          destination: trip.route.destination
        },
        vehicle: {
          plateNumber: trip.vehicle.plateNumber,
          fleetNumber: trip.vehicle.fleetNumber,
          capacity: trip.vehicle.capacity
        },
        driver: {
          name: trip.driver.user.displayName,
          phone: trip.driver.user.phone
        },
        summary: {
          totalPassengers: passengers.length,
          totalSeatsBooked,
          capacity: trip.vehicle.capacity,
          totalCollectedMinor,
          currency: currencies.length === 1 ? currencies[0] : null
        },
        passengers
      }
    });
  } catch (error) {
    next(error);
  }
});
