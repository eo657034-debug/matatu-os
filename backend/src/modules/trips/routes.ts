import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { recordAudit } from "../audit/audit.js";
import { publishSaccoEvent } from "../../realtime/socket.js";
import { computeTripProgress } from "../operations/progress.js";
import { verifyBoardingToken } from "../bookings/boardingPass.js";
import { buildTripAssignmentSms, buildTripCancelledDriverSms, buildTripCancelledSms } from "../notifications/sms.js";
import { enqueueSms } from "../../jobs/outbox.js";
import { calculateRefund } from "../bookings/refunds.js";

const createTripSchema = z.object({
  routeId: z.string().min(1),
  vehicleId: z.string().min(1),
  driverId: z.string().min(1),
  scheduledAt: z.coerce.date()
});

const statusSchema = z.object({ status: z.enum(["BOARDING", "IN_TRANSIT", "COMPLETED", "CANCELLED"]) });
const boardingVerifySchema = z.object({
  token: z.string().trim().min(10).max(512),
  seatNumbers: z.array(z.number().int().min(1).max(200)).max(20).optional()
});
const transitions: Record<string, string[]> = {
  SCHEDULED: ["BOARDING", "CANCELLED"],
  BOARDING: ["IN_TRANSIT", "CANCELLED"],
  IN_TRANSIT: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: []
};
const OPEN_TRIP_STATUSES = ["SCHEDULED", "BOARDING", "IN_TRANSIT"] as const;
const CREW_VIEWER_ROLES = ["CONDUCTOR", "TURNBOY", "INSPECTOR"];

export const tripsRouter: Router = Router({ mergeParams: true });

/**
 * A primary driver may act only on their own trip. A relief driver may take
 * over any trip running on a vehicle they are assigned to, which is what lets
 * a spare driver finish a shift without an admin re-creating the trip.
 */
async function assertDriverAssignment(req: AuthenticatedRequest, trip: { driverId: string; vehicleId: string }) {
  const role = req.auth?.role;
  if (role !== "DRIVER" && role !== "RELIEF_DRIVER") return;
  const driver = await prisma.driver.findUnique({ where: { userId: req.auth!.userId }, select: { id: true } });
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

interface CancellableTrip {
  id: string;
  saccoId: string;
  routeId: string;
  vehicleId: string;
  driverId: string;
  status: string;
  scheduledAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
}

/**
 * Cancelling a trip is a financial event, not just a status flip: unpaid holds
 * are released so no seat is sold on a bus that will not run, every confirmed
 * passenger gets a full-fare refund request (the existing policy for an
 * operator cancellation), and both the passengers and the driver are told.
 * Refunds stay REQUESTED until an administrator pays them, and a booking whose
 * passenger already boarded is left untouched and reported for manual follow-up.
 */
async function cancelTripWithCascade(req: AuthenticatedRequest, trip: CancellableTrip) {
  const now = new Date();
  const outcome = await prisma.$transaction(async (tx: any) => {
    const claim = await tx.trip.updateMany({
      where: { id: trip.id, status: trip.status },
      data: { status: "CANCELLED" }
    });
    if (claim.count !== 1) throw new HttpError(409, "This trip changed while it was being cancelled. Reload and try again.", "TRIP_STATUS_CONFLICT");

    const bookings = await tx.booking.findMany({
      where: { tripId: trip.id, status: { in: ["HELD", "CONFIRMED"] } },
      select: {
        id: true,
        reference: true,
        status: true,
        fareAmountMinor: true,
        currency: true,
        passenger: { select: { phone: true } },
        assignedSeats: { select: { boardedAt: true } },
        refunds: { where: { status: { in: ["REQUESTED", "APPROVED", "PAID"] } }, select: { id: true } }
      }
    });

    const heldBookingIds = bookings.filter((booking: any) => booking.status === "HELD").map((booking: any) => booking.id);
    let expiredHolds = 0;
    if (heldBookingIds.length > 0) {
      const expired = await tx.booking.updateMany({
        where: { id: { in: heldBookingIds }, status: "HELD" },
        data: { status: "EXPIRED", holdExpiresAt: now }
      });
      expiredHolds = expired.count;
    }

    const notices: Array<{ bookingId: string; reference: string; phone: string; amountMinor: number; currency: string }> = [];
    let refundsRequested = 0;
    let refundAmountMinor = 0;
    let boardedBookings = 0;
    let skippedExistingRefund = 0;

    for (const booking of bookings.filter((entry: any) => entry.status === "CONFIRMED")) {
      if (booking.assignedSeats.some((seat: any) => seat.boardedAt !== null)) {
        boardedBookings += 1;
        continue;
      }
      if (booking.refunds.length > 0) {
        skippedExistingRefund += 1;
        continue;
      }
      const claimed = await tx.booking.updateMany({
        where: { id: booking.id, status: "CONFIRMED" },
        data: { status: "CANCELLED", cancelledAt: now }
      });
      if (claimed.count !== 1) continue;
      await tx.boardingPass.updateMany({ where: { bookingId: booking.id, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: now } });

      const decision = calculateRefund({ fareAmountMinor: booking.fareAmountMinor, scheduledAt: trip.scheduledAt, tripStatus: "CANCELLED", now });
      if (decision.policy !== "NONE" && decision.amountMinor > 0) {
        await tx.refund.create({
          data: {
            bookingId: booking.id,
            tripId: trip.id,
            requestedByUserId: req.auth?.userId ?? null,
            amountMinor: decision.amountMinor,
            currency: booking.currency,
            policy: decision.policy,
            reason: "Trip cancelled by the SACCO",
            status: "REQUESTED"
          }
        });
        refundsRequested += 1;
        refundAmountMinor += decision.amountMinor;
        notices.push({ bookingId: booking.id, reference: booking.reference, phone: booking.passenger.phone, amountMinor: decision.amountMinor, currency: booking.currency });
      }
    }

    await recordAudit({
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      action: "TRIP_CANCELLED",
      entity: "Trip",
      entityId: trip.id,
      metadata: {
        saccoId: trip.saccoId,
        routeId: trip.routeId,
        vehicleId: trip.vehicleId,
        driverId: trip.driverId,
        expiredHolds,
        refundsRequested,
        refundAmountMinor,
        boardedBookingsNeedingFollowUp: boardedBookings,
        skippedExistingRefund,
        actorRole: req.auth?.role ?? null
      }
    }, tx);

    return { expiredHolds, refundsRequested, refundAmountMinor, boardedBookings, notices };
  }, { isolationLevel: "Serializable", maxWait: 30_000, timeout: 30_000 });

  let passengersNotified = 0;
  try {
    const detail = await prisma.trip.findUniqueOrThrow({
      where: { id: trip.id },
      select: {
        route: { select: { name: true } },
        sacco: { select: { name: true } },
        driver: { select: { user: { select: { phone: true } } } }
      }
    });
    for (const notice of outcome.notices) {
      const queued = await enqueueSms({
        to: notice.phone,
        dedupeKey: `trip-cancelled:${notice.bookingId}`,
        message: buildTripCancelledSms({
          saccoName: detail.sacco.name,
          routeName: detail.route.name,
          scheduledAt: trip.scheduledAt,
          bookingReference: notice.reference,
          refundAmountMinor: notice.amountMinor,
          currency: notice.currency
        })
      });
      if (queued.queued || queued.duplicate) passengersNotified += 1;
    }
    const driverPhone = detail.driver.user.phone;
    if (driverPhone) {
      await enqueueSms({
        to: driverPhone,
        dedupeKey: `trip-cancelled-driver:${trip.id}`,
        message: buildTripCancelledDriverSms({ saccoName: detail.sacco.name, routeName: detail.route.name, scheduledAt: trip.scheduledAt })
      });
    }
  } catch (error) {
    console.error(`[Trips] Cancellation notices not queued (${error instanceof Error ? error.name : "UNKNOWN"}) for trip ${trip.id}.`);
  }

  const currencies = [...new Set(outcome.notices.map((notice) => notice.currency))];
  return {
    trip: { ...trip, status: "CANCELLED" as const },
    summary: {
      expiredHolds: outcome.expiredHolds,
      refundsRequested: outcome.refundsRequested,
      refundAmountMinor: outcome.refundAmountMinor,
      currency: currencies.length === 1 ? currencies[0]! : null,
      boardedBookingsNeedingFollowUp: outcome.boardedBookings,
      passengersNotified
    }
  };
}

tripsRouter.get("/", authenticate, requireSaccoMembership, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const role = req.auth?.role;
    const trips = await prisma.trip.findMany({
      where: {
        saccoId,
        ...(role === "DRIVER" && req.auth ? { driver: { userId: req.auth.userId } } : {}),
        ...(role === "RELIEF_DRIVER" && req.auth ? { vehicle: { assignments: { some: { driver: { userId: req.auth.userId } } } } } : {}),
        ...(role === "RELIEF_DRIVER" ? { status: { in: [...OPEN_TRIP_STATUSES] } } : {}),
        ...(role && CREW_VIEWER_ROLES.includes(role) ? { status: { in: [...OPEN_TRIP_STATUSES] } } : {})
      },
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
      prisma.route.findFirst({
        where: { id: input.routeId, saccoId, active: true },
        select: { id: true, name: true, origin: true, destination: true, sacco: { select: { name: true } } }
      }),
      prisma.vehicle.findFirst({ where: { id: input.vehicleId, saccoId, active: true }, select: { id: true, plateNumber: true } }),
      prisma.driver.findUnique({ where: { id: input.driverId }, select: { id: true, userId: true } }),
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

    // The driver has no socket subscription, so the assignment is pushed by SMS.
    // A notification failure must never fail the trip itself.
    try {
      const driverUser = await prisma.user.findUnique({ where: { id: driver.userId }, select: { phone: true } });
      if (driverUser?.phone) {
        await enqueueSms({
          to: driverUser.phone,
          dedupeKey: `trip-assigned:${trip.id}`,
          message: buildTripAssignmentSms({
            saccoName: route.sacco.name,
            routeName: route.name,
            origin: route.origin,
            destination: route.destination,
            plateNumber: vehicle.plateNumber,
            scheduledAt: trip.scheduledAt
          })
        });
      }
    } catch (error) {
      console.error(`[Trips] Driver assignment SMS not queued (${error instanceof Error ? error.name : "UNKNOWN"}) for trip ${trip.id}.`);
    }

    res.status(201).json({ data: trip });
  } catch (error) {
    next(error);
  }
});

tripsRouter.patch("/:tripId/status", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "DRIVER", "RELIEF_DRIVER"), validate(statusSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRIP_ID_REQUIRED");
    const trip = await prisma.trip.findFirst({ where: { id: tripId, saccoId } });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    await assertDriverAssignment(req, trip);
    const { status } = statusSchema.parse(req.body);
    if (!transitions[trip.status]?.includes(status)) throw new HttpError(409, `Trip cannot transition from ${trip.status} to ${status}`, "TRIP_TRANSITION_INVALID");

    if (status === "CANCELLED") {
      const cancelled = await cancelTripWithCascade(req, trip);
      publishSaccoEvent(String(saccoId), "trip:status", { tripId: trip.id, status: "CANCELLED", updatedAt: new Date().toISOString() }, trip.id);
      res.json({ data: { ...cancelled.trip, cancellation: cancelled.summary } });
      return;
    }

    const updated = await prisma.trip.update({ where: { id: trip.id }, data: { status, startedAt: status === "IN_TRANSIT" ? new Date() : trip.startedAt, completedAt: status === "COMPLETED" ? new Date() : trip.completedAt } });
    await recordAudit({
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      action: "TRIP_STATUS_CHANGED",
      entity: "Trip",
      entityId: updated.id,
      metadata: {
        saccoId,
        from: trip.status,
        to: updated.status,
        actorRole: req.auth?.role ?? null,
        ...(req.auth?.role === "RELIEF_DRIVER" ? { reliefTakeover: true, primaryDriverId: trip.driverId } : {})
      }
    });
    publishSaccoEvent(String(saccoId), "trip:status", { tripId: trip.id, status: updated.status, updatedAt: new Date().toISOString() }, trip.id);
    res.json({ data: updated });
  } catch (error) {
    next(error);
  }
});

tripsRouter.get("/:tripId/progress", authenticate, requireSaccoMembership, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "TRIP_ID_REQUIRED");
    res.setHeader("Cache-Control", "no-store");
    const trip = await prisma.trip.findFirst({
      where: { id: tripId, saccoId },
      select: {
        id: true,
        status: true,
        scheduledAt: true,
        startedAt: true,
        route: { select: { stages: { select: { id: true, name: true, sequence: true, latitude: true, longitude: true }, orderBy: { sequence: "asc" } } } },
        locations: { select: { latitude: true, longitude: true, recordedAt: true }, orderBy: { recordedAt: "desc" }, take: 2 }
      }
    });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    const [latest, previous] = trip.locations;
    const progress = computeTripProgress({
      tripId: trip.id,
      status: trip.status,
      scheduledAt: trip.scheduledAt,
      startedAt: trip.startedAt,
      stages: trip.route.stages,
      latestLocation: latest ?? null,
      previousLocation: previous ?? null
    });
    res.json({ data: progress });
  } catch (error) {
    next(error);
  }
});

tripsRouter.post("/:tripId/boarding/verify", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "DRIVER", "RELIEF_DRIVER"), validate(boardingVerifySchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId || !req.auth) throw new HttpError(400, "SACCO and trip IDs are required", "TRIP_ID_REQUIRED");
    const input = boardingVerifySchema.parse(req.body);

    const token = verifyBoardingToken(input.token);
    if (!token) throw new HttpError(400, "Boarding code is invalid or was not issued by this system", "BOARDING_PASS_INVALID");
    if (token.tripId !== tripId) throw new HttpError(409, "This boarding pass belongs to a different trip", "BOARDING_PASS_TRIP_MISMATCH");

    const trip = await prisma.trip.findFirst({
      where: { id: tripId, saccoId },
      select: { id: true, driverId: true, vehicleId: true, status: true, route: { select: { stages: { select: { id: true, name: true, sequence: true }, orderBy: { sequence: "asc" } } } } }
    });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    await assertDriverAssignment(req, trip);
    if (trip.status !== "BOARDING" && trip.status !== "IN_TRANSIT") throw new HttpError(409, "Boarding can be verified only while the trip is boarding or in transit", "TRIP_NOT_BOARDING");

    const pass = await prisma.boardingPass.findUnique({
      where: { bookingId: token.bookingId },
      include: {
        booking: {
          select: {
            id: true,
            reference: true,
            status: true,
            seats: true,
            fromStageId: true,
            toStageId: true,
            passenger: { select: { displayName: true } },
            assignedSeats: { orderBy: { seatNumber: "asc" } }
          }
        }
      }
    });
    if (!pass || pass.tripId !== tripId) throw new HttpError(404, "Boarding pass not found for this trip", "BOARDING_PASS_NOT_FOUND");
    if (pass.status === "REVOKED") throw new HttpError(409, "This boarding pass was revoked", "BOARDING_PASS_REVOKED");
    if (pass.booking.status !== "CONFIRMED") throw new HttpError(409, "This booking is not confirmed", "BOOKING_NOT_CONFIRMED");

    const stagesById = new Map(trip.route.stages.map((stage) => [stage.id, stage.name]));
    const assignedNumbers = pass.booking.assignedSeats.map((seat) => seat.seatNumber);
    const alreadyBoardedSeats = pass.booking.assignedSeats.filter((seat) => seat.boardedAt !== null).map((seat) => seat.seatNumber);
    const requestedSeats = input.seatNumbers ?? assignedNumbers;
    if (requestedSeats.some((seatNumber) => !assignedNumbers.includes(seatNumber))) {
      throw new HttpError(409, "One or more scanned seats do not belong to this booking", "BOARDING_SEAT_MISMATCH");
    }

    if (pass.status === "USED") {
      return res.json({
        data: {
          tripId,
          bookingId: pass.booking.id,
          bookingReference: pass.booking.reference,
          passengerName: pass.booking.passenger.displayName,
          seatNumbers: assignedNumbers,
          fromStage: pass.booking.fromStageId ? (stagesById.get(pass.booking.fromStageId) ?? "Unknown") : "Route origin",
          toStage: pass.booking.toStageId ? (stagesById.get(pass.booking.toStageId) ?? "Unknown") : "Route destination",
          boardedAt: (pass.usedAt ?? new Date()).toISOString(),
          alreadyBoarded: true
        }
      });
    }

    const now = new Date();
    const boarded = await prisma.$transaction(async (tx: any) => {
      const claim = await (tx as any).boardingPass.updateMany({ where: { bookingId: pass.bookingId, status: "ACTIVE" }, data: { status: "USED", usedAt: now, usedByUserId: req.auth!.userId } });
      if (claim.count !== 1) return false;
      await (tx as any).bookingSeat.updateMany({
        where: { bookingId: pass.bookingId, seatNumber: { in: requestedSeats }, boardedAt: null },
        data: { boardedAt: now, boardedByUserId: req.auth!.userId, boardingStageId: pass.booking.fromStageId }
      });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "BOARDING_VERIFIED",
        entity: "Booking",
        entityId: pass.bookingId,
        metadata: { saccoId, tripId, reference: pass.booking.reference, seatNumbers: requestedSeats, alreadyBoardedSeats, actorRole: req.auth!.role }
      }, tx);
      return true;
    });

    if (!boarded) {
      return res.json({
        data: {
          tripId,
          bookingId: pass.booking.id,
          bookingReference: pass.booking.reference,
          passengerName: pass.booking.passenger.displayName,
          seatNumbers: assignedNumbers,
          fromStage: pass.booking.fromStageId ? (stagesById.get(pass.booking.fromStageId) ?? "Unknown") : "Route origin",
          toStage: pass.booking.toStageId ? (stagesById.get(pass.booking.toStageId) ?? "Unknown") : "Route destination",
          boardedAt: now.toISOString(),
          alreadyBoarded: true
        }
      });
    }

    publishSaccoEvent(saccoId, "boarding:verified", { tripId, bookingId: pass.bookingId, seatNumbers: requestedSeats }, tripId);
    res.json({
      data: {
        tripId,
        bookingId: pass.booking.id,
        bookingReference: pass.booking.reference,
        passengerName: pass.booking.passenger.displayName,
        seatNumbers: requestedSeats,
        fromStage: pass.booking.fromStageId ? (stagesById.get(pass.booking.fromStageId) ?? "Unknown") : "Route origin",
        toStage: pass.booking.toStageId ? (stagesById.get(pass.booking.toStageId) ?? "Unknown") : "Route destination",
        boardedAt: now.toISOString(),
        alreadyBoarded: false
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Manifest endpoint (NTSA passenger compliance & stage clearance)
 * Returns the list of confirmed passengers, boarding/alighting stages, and references.
 */
tripsRouter.get("/:tripId/manifest", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "DRIVER", "RELIEF_DRIVER"), async (req: AuthenticatedRequest, res, next) => {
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
            passenger: { select: { id: true, displayName: true, phone: true } },
            assignedSeats: { orderBy: { seatNumber: "asc" } }
          },
          orderBy: { createdAt: "asc" }
        }
      }
    });

    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    await assertDriverAssignment(req, trip);

    // Crew see the manifest only for the trip they are working. Past-trip
    // passenger details stay with the office and the assigned driver.
    const crewManifestRoles: readonly string[] = [...CREW_VIEWER_ROLES, "RELIEF_DRIVER"];
    if (req.auth && crewManifestRoles.includes(req.auth.role) && !OPEN_TRIP_STATUSES.some(status => status === trip.status)) {
      throw new HttpError(403, "Crew can open the manifest only while the trip is scheduled, boarding or in transit", "TRIP_NOT_OPEN");
    }

    // Loaders and inspectors run the manifest; fares and takings stay with the
    // conductor, driver and SACCO office so crew never see revenue split.
    const showFares = !["TURNBOY", "INSPECTOR"].includes(req.auth?.role ?? "");
    const stagesById = new Map(trip.route.stages.map((s) => [s.id, s.name]));

    const passengers = trip.bookings.map((booking) => {
      const boarded = booking.assignedSeats.filter((seat) => seat.boardedAt !== null);
      const boardingStatus = boarded.length === 0 ? "NOT_BOARDED" : boarded.length >= booking.assignedSeats.length ? "BOARDED" : "PARTIAL";
      return {
        bookingReference: booking.reference,
        passengerName: booking.passenger.displayName,
        passengerPhone: booking.passenger.phone,
        seats: booking.seats,
        seatNumbers: booking.assignedSeats.map((seat) => seat.seatNumber),
        boardedSeatNumbers: boarded.map((seat) => seat.seatNumber),
        boardingStatus,
        boardedAt: boarded.length > 0 ? (boarded[boarded.length - 1]?.boardedAt?.toISOString() ?? null) : null,
        fromStageId: booking.fromStageId,
        toStageId: booking.toStageId,
        fromStage: booking.fromStageId ? (stagesById.get(booking.fromStageId) ?? "Unknown") : trip.route.origin,
        toStage: booking.toStageId ? (stagesById.get(booking.toStageId) ?? "Unknown") : trip.route.destination,
        source: booking.source,
        fareAmountMinor: showFares ? booking.fareAmountMinor : null,
        currency: booking.currency,
        confirmedAt: booking.confirmedAt?.toISOString() ?? null
      };
    });

    const totalSeatsBooked = passengers.reduce((sum, p) => sum + p.seats, 0);
    const totalBoardedSeats = passengers.reduce((sum, p) => sum + p.boardedSeatNumbers.length, 0);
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
          destination: trip.route.destination,
          stages: trip.route.stages.map((stage) => ({
            id: stage.id,
            name: stage.name,
            sequence: stage.sequence,
            latitude: stage.latitude,
            longitude: stage.longitude
          }))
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
          totalBoardedSeats,
          capacity: trip.vehicle.capacity,
          totalCollectedMinor: showFares ? totalCollectedMinor : null,
          currency: showFares && currencies.length === 1 ? currencies[0] : null
        },
        passengers
      }
    });
  } catch (error) {
    next(error);
  }
});
