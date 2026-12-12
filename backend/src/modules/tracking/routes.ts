import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { requireSaccoFeature } from "../auth/entitlements.js";
import { publishSaccoEvent } from "../../realtime/socket.js";
import { recordAudit } from "../audit/audit.js";
import { isGpsBatchSampleAcceptable, isLocationFresh } from "./freshness.js";
import { computeTripProgress } from "../operations/progress.js";

const locationSchema = z.object({
  clientEventId: z.string().trim().min(8).max(128),
  latitude: z.number().finite().gte(-90).lte(90),
  longitude: z.number().finite().gte(-180).lte(180),
  accuracyM: z.number().finite().positive().max(1000).optional(),
  recordedAt: z.coerce.date().default(() => new Date())
});

const batchLocationSchema = z.object({
  locations: z.array(locationSchema).min(1).max(100)
});

const MAX_FUTURE_MS = 5 * 60_000;

/**
 * Primary drivers report GPS only for their own trip. A relief driver reports
 * for any trip on a vehicle the SACCO assigned them to, and the first relief
 * report on a trip is written to the audit trail as a takeover record.
 */
async function assertTrackingDriver(userId: string, role: string, trip: { driverId: string; vehicleId: string }) {
  const driver = await prisma.driver.findUnique({ where: { userId }, select: { id: true } });
  if (!driver) throw new HttpError(403, "No driver profile is linked to this account", "TRIP_DRIVER_MISMATCH");
  if (role === "DRIVER") {
    if (driver.id !== trip.driverId) throw new HttpError(403, "Driver is not assigned to this trip", "TRIP_DRIVER_MISMATCH");
    return;
  }
  const assignment = await prisma.vehicleDriver.findUnique({
    where: { vehicleId_driverId: { vehicleId: trip.vehicleId, driverId: driver.id } },
    select: { vehicleId: true }
  });
  if (!assignment) throw new HttpError(403, "Relief driver is not assigned to this vehicle", "TRIP_DRIVER_MISMATCH");
}

async function recordReliefTakeoverOnce(saccoId: string, tripId: string, primaryDriverId: string, userId: string) {
  const existing = await prisma.auditEvent.findFirst({
    where: { action: "TRIP_RELIEF_GPS_STARTED", entity: "Trip", entityId: tripId },
    select: { id: true }
  });
  if (existing) return;
  await recordAudit({
    actorId: userId,
    action: "TRIP_RELIEF_GPS_STARTED",
    entity: "Trip",
    entityId: tripId,
    metadata: { saccoId, reliefDriverUserId: userId, primaryDriverId }
  });
}

export const trackingRouter: Router = Router({ mergeParams: true });

trackingRouter.post("/location", authenticate, requireSaccoMembership, requireRoles("DRIVER", "RELIEF_DRIVER"), validate(locationSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRACKING_TARGET_REQUIRED");
    const input = locationSchema.parse(req.body);
    if (input.recordedAt.getTime() > Date.now() + MAX_FUTURE_MS) throw new HttpError(400, "GPS timestamp is too far in the future", "GPS_TIMESTAMP_INVALID");

    const trip = await prisma.trip.findFirst({ where: { id: tripId, saccoId }, select: { id: true, driverId: true, vehicleId: true, status: true } });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    await assertTrackingDriver(req.auth!.userId, req.auth!.role, trip);
    if (trip.status !== "IN_TRANSIT") throw new HttpError(409, "GPS updates are accepted only while the trip is in transit", "TRIP_NOT_IN_TRANSIT");
    const existing = await prisma.tripLocation.findUnique({ where: { clientEventId: input.clientEventId } });
    if (existing) {
      if (existing.tripId !== tripId) throw new HttpError(409, "Client event ID was already used for another trip", "GPS_EVENT_REUSED");
      res.status(200).json({ data: existing, idempotent: true });
      return;
    }
    if (["COMPLETED", "CANCELLED"].includes(trip.status)) throw new HttpError(409, "GPS updates are not accepted for a finished trip", "TRIP_NOT_ACTIVE");
    if (req.auth!.role === "RELIEF_DRIVER") await recordReliefTakeoverOnce(String(saccoId), tripId, trip.driverId, req.auth!.userId);

    const latest = await prisma.tripLocation.findFirst({ where: { tripId }, orderBy: { recordedAt: "desc" } });
    if (latest && input.recordedAt < latest.recordedAt) throw new HttpError(409, "GPS update is older than the latest accepted location", "GPS_UPDATE_OUT_OF_ORDER");
    const { accuracyM, ...locationInput } = input;
    const location = await prisma.tripLocation.create({ data: { tripId, ...locationInput, ...(accuracyM !== undefined ? { accuracyM } : {}) } });
    publishSaccoEvent(String(saccoId), "tracking:location", { tripId, location, isFresh: isLocationFresh(location.recordedAt) }, String(tripId));
    res.status(201).json({ data: location, idempotent: false });
  } catch (error) {
    next(error);
  }
});

/**
 * Offline GPS breadcrumb batch upload (for vehicles emerging from cellular dead-zones)
 */
trackingRouter.post("/location/batch", authenticate, requireSaccoMembership, requireRoles("DRIVER", "RELIEF_DRIVER"), validate(batchLocationSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRACKING_TARGET_REQUIRED");

    const trip = await prisma.trip.findFirst({ where: { id: tripId, saccoId }, select: { id: true, driverId: true, vehicleId: true, status: true } });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    if (trip.status !== "IN_TRANSIT") throw new HttpError(409, "GPS updates are accepted only while the trip is in transit", "TRIP_NOT_IN_TRANSIT");

    await assertTrackingDriver(req.auth!.userId, req.auth!.role, trip);
    if (req.auth!.role === "RELIEF_DRIVER") await recordReliefTakeoverOnce(String(saccoId), tripId, trip.driverId, req.auth!.userId);

    const { locations } = batchLocationSchema.parse(req.body);
    // Lock the trip while accepting a batch so two phones cannot insert an
    // older batch after a newer point has already become the latest location.
    const batch = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      const latestBeforeBatch = await tx.tripLocation.findFirst({ where: { tripId }, orderBy: { recordedAt: "desc" } });
      const sorted = [...locations].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());

      let insertedCount = 0;
      let latestInsertedLocation: any = null;

      for (const item of sorted) {
        if (!isGpsBatchSampleAcceptable(item.recordedAt, latestBeforeBatch?.recordedAt ?? null)) continue;

        const existing = await tx.tripLocation.findUnique({ where: { clientEventId: item.clientEventId } });
        if (existing) continue;

        const { accuracyM, ...locationInput } = item;
        const created = await tx.tripLocation.create({
          data: {
            tripId,
            ...locationInput,
            ...(accuracyM !== undefined ? { accuracyM } : {})
          }
        });

        insertedCount++;
        latestInsertedLocation = created;
      }

      return { latestBeforeBatch, insertedCount, latestInsertedLocation };
    }, { isolationLevel: "Serializable" });

    const { latestBeforeBatch, insertedCount, latestInsertedLocation } = batch;

    if (latestInsertedLocation && (!latestBeforeBatch || latestInsertedLocation.recordedAt > latestBeforeBatch.recordedAt)) {
      publishSaccoEvent(String(saccoId), "tracking:location", {
        tripId,
        location: latestInsertedLocation,
        isFresh: isLocationFresh(latestInsertedLocation.recordedAt)
      }, String(tripId));
    }

    res.status(200).json({
      data: {
        tripId,
        submittedCount: locations.length,
        insertedCount,
        latestLocation: latestInsertedLocation
      }
    });
  } catch (error) {
    next(error);
  }
});

trackingRouter.get("/location/latest", authenticate, requireSaccoMembership, requireSaccoFeature("fleet_map_tracking"), async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRACKING_TARGET_REQUIRED");
    res.setHeader("Cache-Control", "no-store");
    const trip = await prisma.trip.findFirst({ where: { id: tripId, saccoId }, select: { id: true, status: true } });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    const location = await prisma.tripLocation.findFirst({ where: { tripId }, orderBy: { recordedAt: "desc" } });
    if (!location) return res.json({ data: { tripId, status: trip.status, location: null, isFresh: false } });
    res.json({ data: { tripId, status: trip.status, location, isFresh: isLocationFresh(location.recordedAt), freshnessWindowSeconds: 90 } });
  } catch (error) {
    next(error);
  }
});

/**
 * Live fleet map radar for SACCO Admin: returns the latest known GPS location for all active trips.
 * Includes driver contact details, so it is restricted to SACCO staff roles.
 */
trackingRouter.get("/fleet/radar", authenticate, requireSaccoMembership, requireSaccoFeature("fleet_map_tracking"), requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    res.setHeader("Cache-Control", "no-store");

    const activeTrips = await prisma.trip.findMany({
      where: {
        saccoId,
        status: { in: ["BOARDING", "IN_TRANSIT"] }
      },
      include: {
        vehicle: { select: { fleetNumber: true, plateNumber: true, vehicleClass: true, modelName: true, capacity: true } },
        driver: { include: { user: { select: { displayName: true, phone: true } } } },
        route: {
          select: {
            name: true,
            origin: true,
            destination: true,
            stages: { select: { id: true, name: true, sequence: true, latitude: true, longitude: true }, orderBy: { sequence: "asc" } }
          }
        },
        locations: {
          orderBy: { recordedAt: "desc" },
          take: 2
        }
      }
    });

    const now = Date.now();
    const radar = activeTrips.map((trip) => {
      const [latestLoc, previousLoc] = trip.locations;
      const latest = latestLoc ?? null;
      const isFresh = latest ? isLocationFresh(latest.recordedAt, now) : false;
      const { stages, ...route } = trip.route;
      return {
        tripId: trip.id,
        status: trip.status,
        scheduledAt: trip.scheduledAt.toISOString(),
        route,
        vehicle: trip.vehicle,
        driver: {
          name: trip.driver.user.displayName,
          phone: trip.driver.user.phone
        },
        location: latest,
        isFresh,
        progress: computeTripProgress({
          tripId: trip.id,
          status: trip.status,
          scheduledAt: trip.scheduledAt,
          startedAt: trip.startedAt,
          stages,
          latestLocation: latest,
          previousLocation: previousLoc ?? null
        })
      };
    });

    res.json({ data: radar });
  } catch (error) {
    next(error);
  }
});
