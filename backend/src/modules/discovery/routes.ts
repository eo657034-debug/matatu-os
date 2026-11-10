import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam } from "../../http/validation.js";
import { authenticate, requireRoles } from "../auth/middleware.js";
import { matchesJourney } from "./matching.js";
import { isLocationFresh } from "../tracking/freshness.js";
import { computeTripProgress } from "../operations/progress.js";

const searchQuery = z.object({ from: z.string().trim().max(120).optional(), to: z.string().trim().max(120).optional() });
export const discoveryRouter: Router = Router({ mergeParams: true });

/** Names of active SACCOs. Any signed-in person can list them; nothing financial is included. */
export const discoveryIndexRouter: Router = Router();
discoveryIndexRouter.get("/networks", authenticate, async (_req, res, next) => {
  try {
    const networks = await prisma.sacco.findMany({
      where: { active: true },
      select: { id: true, name: true, registration: true },
      orderBy: { name: "asc" }
    });
    res.setHeader("Cache-Control", "private, max-age=30");
    res.json({ data: networks });
  } catch (error) { next(error); }
});

discoveryRouter.get("/tracking/active", authenticate, requireRoles("PASSENGER"), async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    res.setHeader("Cache-Control", "no-store");
    const trips = await prisma.trip.findMany({
      where: { saccoId, status: "IN_TRANSIT", route: { active: true } },
      include: {
        route: {
          select: {
            name: true,
            origin: true,
            destination: true,
            stages: { select: { id: true, name: true, sequence: true, latitude: true, longitude: true }, orderBy: { sequence: "asc" } }
          }
        },
        vehicle: { select: { fleetNumber: true, plateNumber: true } },
        locations: { select: { latitude: true, longitude: true, recordedAt: true }, orderBy: { recordedAt: "desc" }, take: 2 }
      },
      orderBy: { scheduledAt: "asc" }
    });
    const tracking = trips.map((trip) => {
      const [latestLoc, previousLoc] = trip.locations;
      const location = latestLoc ?? null;
      const { stages, ...route } = trip.route;
      return {
        tripId: trip.id,
        status: trip.status,
        route,
        vehicle: trip.vehicle,
        location: location ? { latitude: location.latitude, longitude: location.longitude, recordedAt: location.recordedAt.toISOString() } : null,
        isFresh: location ? isLocationFresh(location.recordedAt) : false,
        progress: computeTripProgress({
          tripId: trip.id,
          status: trip.status,
          scheduledAt: trip.scheduledAt,
          startedAt: trip.startedAt,
          stages,
          latestLocation: location,
          previousLocation: previousLoc ?? null
        })
      };
    });
    res.json({ data: tracking });
  } catch (error) { next(error); }
});

discoveryRouter.get("/routes", authenticate, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const query = searchQuery.parse(req.query);
    const routes = await prisma.route.findMany({ where: { saccoId, active: true }, include: { stages: { orderBy: { sequence: "asc" } } }, orderBy: { name: "asc" } });
    const filtered = routes.filter((route) => matchesJourney(route.stages, query.from, query.to));
    res.json({ data: filtered });
  } catch (error) { next(error); }
});

discoveryRouter.get("/trips", authenticate, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const query = searchQuery.parse(req.query);
    const trips = await prisma.trip.findMany({
      where: { saccoId, status: { in: ["SCHEDULED", "BOARDING", "IN_TRANSIT"] }, route: { active: true } },
      include: {
        route: { include: { stages: { orderBy: { sequence: "asc" } } } },
        vehicle: { select: { id: true, fleetNumber: true, plateNumber: true, capacity: true, vehicleClass: true, modelName: true } },
        driver: { include: { user: { select: { displayName: true } } } }
      },
      orderBy: { scheduledAt: "asc" }
    });
    const filtered = trips.filter((trip) => matchesJourney(trip.route.stages, query.from, query.to));
    res.json({ data: filtered });
  } catch (error) { next(error); }
});
