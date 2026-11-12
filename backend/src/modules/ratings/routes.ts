import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { recordAudit } from "../audit/audit.js";

const submitRatingSchema = z.object({
  bookingId: z.string().min(1),
  stars: z.number().int().gte(1).lte(5),
  comment: z.string().trim().max(500).optional()
});

const ratingInclude = {
  driver: { select: { id: true, user: { select: { displayName: true } } } },
  passenger: { select: { displayName: true } },
  trip: { select: { scheduledAt: true, route: { select: { name: true } } } }
} as const;

function toRatingItem(rating: {
  id: string; stars: number; comment: string | null; createdAt: Date; bookingId: string; tripId: string; driverId: string;
  driver: { id: string; user: { displayName: string } };
  passenger: { displayName: string };
  trip: { scheduledAt: Date; route: { name: string } | null };
}) {
  return {
    id: rating.id,
    driverId: rating.driverId,
    driverName: rating.driver.user.displayName,
    passengerName: rating.passenger.displayName,
    tripId: rating.tripId,
    bookingId: rating.bookingId,
    routeName: rating.trip.route?.name ?? null,
    stars: rating.stars,
    comment: rating.comment,
    createdAt: rating.createdAt.toISOString()
  };
}

function aggregate(starsList: number[]) {
  const count = starsList.length;
  const average = count ? Number((starsList.reduce((sum, s) => sum + s, 0) / count).toFixed(2)) : 0;
  const distribution = [1, 2, 3, 4, 5].map((star) => ({ stars: star, count: starsList.filter((s) => s === star).length }));
  return { count, average, distribution };
}

export const ratingsRouter: Router = Router({ mergeParams: true });

// Admin/creator/dispatcher view: recent ratings across the SACCO plus a per-driver summary.
ratingsRouter.get("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const [ratings, allStars] = await Promise.all([
      prisma.driverRating.findMany({ where: { saccoId }, include: ratingInclude, orderBy: { createdAt: "desc" }, take: 100 }),
      prisma.driverRating.findMany({ where: { saccoId }, select: { stars: true, driverId: true } })
    ]);

    const byDriver = new Map<string, number[]>();
    for (const rating of allStars) {
      byDriver.set(rating.driverId, [...(byDriver.get(rating.driverId) ?? []), rating.stars]);
    }
    const driverSummaries = [...byDriver.entries()].map(([driverId, starsList]) => ({ driverId, ...aggregate(starsList) }))
      .sort((a, b) => b.average - a.average || b.count - a.count);

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), overall: aggregate(allStars.map((r) => r.stars)), drivers: driverSummaries, items: ratings.map(toRatingItem) } });
  } catch (error) {
    next(error);
  }
});

// Driver view: the authenticated driver's own ratings plus their aggregate.
ratingsRouter.get("/mine", authenticate, requireRoles("DRIVER", "RELIEF_DRIVER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and authentication are required", "SACCO_ID_REQUIRED");

    const driver = await prisma.driver.findUnique({ where: { userId: req.auth.userId }, select: { id: true } });
    if (!driver) throw new HttpError(404, "No driver profile is linked to this account", "DRIVER_NOT_FOUND");

    const [ratings, allStars] = await Promise.all([
      prisma.driverRating.findMany({ where: { driverId: driver.id, trip: { saccoId } }, include: ratingInclude, orderBy: { createdAt: "desc" }, take: 100 }),
      prisma.driverRating.findMany({ where: { driverId: driver.id, trip: { saccoId } }, select: { stars: true } })
    ]);

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), overall: aggregate(allStars.map((r) => r.stars)), items: ratings.map(toRatingItem) } });
  } catch (error) {
    next(error);
  }
});

// Passenger view of a completed booking they own: submit a rating once.
ratingsRouter.post("/", authenticate, requireRoles("PASSENGER"), validate(submitRatingSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and authentication are required", "SACCO_ID_REQUIRED");
    const input = submitRatingSchema.parse(req.body);

    const booking = await prisma.booking.findUnique({
      where: { id: input.bookingId },
      select: { id: true, passengerId: true, status: true, rating: { select: { id: true } }, trip: { select: { id: true, saccoId: true, status: true, driverId: true } } }
    });
    if (!booking || booking.trip.saccoId !== saccoId) throw new HttpError(404, "Booking not found for this SACCO", "BOOKING_NOT_FOUND");
    if (booking.passengerId !== req.auth.userId) throw new HttpError(403, "You can only rate your own booking", "RATING_FORBIDDEN");
    if (booking.status !== "CONFIRMED") throw new HttpError(409, "Only confirmed bookings can be rated", "BOOKING_NOT_RATABLE");
    if (booking.trip.status !== "COMPLETED") throw new HttpError(409, "Rate the driver after the trip is completed", "TRIP_NOT_COMPLETED");
    if (booking.rating) throw new HttpError(409, "This booking has already been rated", "RATING_EXISTS");

    const rating = await prisma.driverRating.create({
      data: {
        saccoId,
        driverId: booking.trip.driverId,
        tripId: booking.trip.id,
        bookingId: booking.id,
        passengerId: req.auth.userId,
        stars: input.stars,
        comment: input.comment ?? null
      },
      include: ratingInclude
    });

    await recordAudit({
      actorId: req.auth.userId,
      action: "DRIVER_RATED",
      entity: "DriverRating",
      entityId: rating.id,
      metadata: { saccoId, bookingId: booking.id, driverId: booking.trip.driverId, stars: input.stars }
    });

    res.status(201).json({ data: toRatingItem(rating) });
  } catch (error) {
    next(error);
  }
});
