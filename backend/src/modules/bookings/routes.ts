import { randomBytes } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, requireRoles, type AuthenticatedRequest } from "../auth/middleware.js";
import { publishSaccoEvent } from "../../realtime/socket.js";
import { recordAudit } from "../audit/audit.js";
import { hashPassword } from "../auth/passwords.js";
import { calculateSegmentLoad } from "./capacity.js";
import { normalizePhone } from "../payments/provider.js";

const createBookingSchema = z.object({
  seats: z.number().int().min(1).max(20),
  idempotencyKey: z.string().trim().min(16).max(128),
  fromStageId: z.string().min(1),
  toStageId: z.string().min(1)
});

const walkInBookingSchema = z.object({
  seats: z.number().int().min(1).max(20),
  idempotencyKey: z.string().trim().min(16).max(128),
  fromStageId: z.string().min(1),
  toStageId: z.string().min(1),
  passengerPhone: z.string().min(9).max(20),
  cashCollectedMinor: z.number().int().nonnegative().optional()
});

const HOLD_MINUTES = 10;

function bookingReference() {
  return `MAT-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function currentNairobiMinute(date: Date) {
  const parts = new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(values.weekday ?? ""), minute: Number(values.hour) * 60 + Number(values.minute) };
}

async function resolveFare(tx: any, routeId: string, fromStageId: string, toStageId: string, now: Date) {
  const local = currentNairobiMinute(now);
  const rules = await tx.fareRule.findMany({ where: { routeId, fromStageId, toStageId, active: true, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }, orderBy: { effectiveFrom: "desc" } });
  return rules.find((rule: any) => rule.daysOfWeek.includes(local.weekday) && local.minute >= rule.startMinute && local.minute <= rule.endMinute) as { amountMinor: number; currency: string } | undefined;
}

export const bookingsRouter: Router = Router({ mergeParams: true });

bookingsRouter.get("/capacity", authenticate, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "BOOKING_TARGET_REQUIRED");
    const fromStageId = typeof req.query.fromStageId === "string" ? req.query.fromStageId : undefined;
    const toStageId = typeof req.query.toStageId === "string" ? req.query.toStageId : undefined;

    const trip = await prisma.trip.findFirst({
      where: { id: tripId, saccoId },
      select: {
        id: true,
        routeId: true,
        status: true,
        vehicle: { select: { capacity: true } },
        route: {
          select: {
            stages: {
              select: { id: true, sequence: true },
              orderBy: { sequence: "asc" }
            }
          }
        }
      }
    });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    const now = new Date();
    await prisma.booking.updateMany({ where: { tripId, status: "HELD", holdExpiresAt: { lte: now } }, data: { status: "EXPIRED" } });

    const activeBookings = await prisma.booking.findMany({
      where: {
        tripId,
        status: { in: ["HELD", "CONFIRMED"] },
        OR: [{ status: "CONFIRMED" }, { holdExpiresAt: { gt: now } }]
      },
      select: { seats: true, fromStageId: true, toStageId: true }
    });

    const segmentLoad = calculateSegmentLoad({
      stages: trip.route.stages,
      capacity: trip.vehicle.capacity,
      activeBookings,
      ...(fromStageId !== undefined ? { candidateFromStageId: fromStageId } : {}),
      ...(toStageId !== undefined ? { candidateToStageId: toStageId } : {})
    });

    res.json({
      data: {
        tripId,
        status: trip.status,
        capacity: trip.vehicle.capacity,
        reservedSeats: segmentLoad.maxReservedAcrossJourney,
        availableSeats: segmentLoad.minAvailableAcrossJourney,
        asOf: now.toISOString(),
        ...(fromStageId ? { fromStageId } : {}),
        ...(toStageId ? { toStageId } : {}),
        segments: segmentLoad.segmentLoads
      }
    });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.post("/", authenticate, requireRoles("PASSENGER"), validate(createBookingSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId || !req.auth) throw new HttpError(400, "Booking target and authentication are required", "BOOKING_TARGET_REQUIRED");
    const input = createBookingSchema.parse(req.body);
    let result: { booking: any; idempotent: boolean } | undefined;
    for (let attempt = 0; attempt < 3 && !result; attempt += 1) {
      try {
        result = await prisma.$transaction(async (tx: any) => {
      const existing = await (tx as any).booking.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (existing) {
        if (existing.passengerId !== req.auth!.userId || existing.tripId !== tripId) throw new HttpError(409, "Idempotency key is already used", "BOOKING_IDEMPOTENCY_REUSED");
        return { booking: existing, idempotent: true };
      }
      const now = new Date();
      await (tx as any).booking.updateMany({ where: { tripId, status: "HELD", holdExpiresAt: { lte: now } }, data: { status: "EXPIRED" } });
      const trip = await tx.trip.findFirst({ where: { id: tripId, saccoId }, select: { id: true, routeId: true, status: true, vehicle: { select: { capacity: true } } } });
      if (!trip || ["COMPLETED", "CANCELLED"].includes(trip.status)) throw new HttpError(409, "Trip is not accepting bookings", "TRIP_NOT_BOOKABLE");
      const allStages = await tx.stage.findMany({
        where: { routeId: trip.routeId },
        select: { id: true, sequence: true },
        orderBy: { sequence: "asc" }
      });
      const fromStage = allStages.find((stage: { id: string }) => stage.id === input.fromStageId);
      const toStage = allStages.find((stage: { id: string }) => stage.id === input.toStageId);
      if (!fromStage || !toStage || fromStage.sequence >= toStage.sequence) {
        throw new HttpError(400, "Pickup must be a route stage before the destination", "BOOKING_STAGES_INVALID");
      }

      const activeBookings = await (tx as any).booking.findMany({
        where: {
          tripId,
          status: { in: ["HELD", "CONFIRMED"] },
          OR: [{ status: "CONFIRMED" }, { holdExpiresAt: { gt: now } }]
        },
        select: { seats: true, fromStageId: true, toStageId: true }
      });

      const segmentLoad = calculateSegmentLoad({
        stages: allStages,
        capacity: trip.vehicle.capacity,
        activeBookings,
        candidateFromStageId: input.fromStageId,
        candidateToStageId: input.toStageId
      });

      if (input.seats > segmentLoad.minAvailableAcrossJourney) {
        throw new HttpError(409, "Not enough seats available on this segment", "CAPACITY_EXCEEDED");
      }
      const fare = await resolveFare(tx, trip.routeId, input.fromStageId, input.toStageId, now);
      if (!fare) throw new HttpError(409, "No approved fare is active for this journey at the current time", "FARE_NOT_CONFIGURED");
      const holdExpiresAt = new Date(now.getTime() + HOLD_MINUTES * 60_000);
      const booking = await (tx as any).booking.create({ data: { reference: bookingReference(), passengerId: req.auth!.userId, tripId, seats: input.seats, idempotencyKey: input.idempotencyKey, fromStageId: input.fromStageId, toStageId: input.toStageId, fareAmountMinor: fare.amountMinor, currency: fare.currency, status: "HELD", holdExpiresAt } });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "BOOKING_CREATED",
        entity: "Booking",
        entityId: booking.id,
        metadata: { saccoId, tripId, reference: booking.reference, seats: booking.seats, fareAmountMinor: fare.amountMinor }
      }, tx);
      return { booking, idempotent: false };
        }, { isolationLevel: "Serializable" });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (!["P2002", "P2034"].includes(code ?? "") || attempt === 2) throw error;
      }
    }
    if (!result) throw new HttpError(503, "Booking could not be completed safely; please retry", "BOOKING_RETRY_REQUIRED");
    if (!result.idempotent) publishSaccoEvent(String(saccoId), "booking:updated", { booking: result.booking, tripId }, String(tripId));
    res.status(result.idempotent ? 200 : 201).json({ data: result.booking, idempotent: result.idempotent });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.post("/walk-in", authenticate, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR"), validate(walkInBookingSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId || !req.auth) throw new HttpError(400, "Booking target and authentication are required", "BOOKING_TARGET_REQUIRED");

    // Enforce active SACCO membership for SACCO staff (except CREATOR)
    if (req.auth.role !== "CREATOR") {
      const membership = await prisma.membership.findUnique({
        where: { userId_saccoId: { userId: req.auth.userId, saccoId } },
        select: { status: true }
      });
      if (membership?.status !== "ACTIVE") throw new HttpError(403, "You are not an active member of this SACCO", "SACCO_ACCESS_DENIED");
    }

    const input = walkInBookingSchema.parse(req.body);
    let normalizedPassengerPhone: string;
    try {
      normalizedPassengerPhone = normalizePhone(input.passengerPhone);
    } catch {
      throw new HttpError(400, "A valid Kenyan passenger phone is required", "WALK_IN_PASSENGER_PHONE_INVALID");
    }
    let result: { booking: any; idempotent: boolean } | undefined;

    for (let attempt = 0; attempt < 3 && !result; attempt += 1) {
      try {
        result = await prisma.$transaction(async (tx: any) => {
          const existing = await (tx as any).booking.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
          if (existing) {
            if (existing.tripId !== tripId) throw new HttpError(409, "Idempotency key is already used for another trip", "BOOKING_IDEMPOTENCY_REUSED");
            return { booking: existing, idempotent: true };
          }

          const now = new Date();
          await (tx as any).booking.updateMany({ where: { tripId, status: "HELD", holdExpiresAt: { lte: now } }, data: { status: "EXPIRED" } });

          const trip = await tx.trip.findFirst({
            where: { id: tripId, saccoId },
            select: { id: true, routeId: true, status: true, vehicle: { select: { capacity: true } } }
          });
          if (!trip || ["COMPLETED", "CANCELLED"].includes(trip.status)) {
            throw new HttpError(409, "Trip is not accepting walk-in passengers", "TRIP_NOT_BOOKABLE");
          }

          const allStages = await tx.stage.findMany({
            where: { routeId: trip.routeId },
            select: { id: true, sequence: true },
            orderBy: { sequence: "asc" }
          });
          const fromStage = allStages.find((stage: { id: string }) => stage.id === input.fromStageId);
          const toStage = allStages.find((stage: { id: string }) => stage.id === input.toStageId);
          if (!fromStage || !toStage || fromStage.sequence >= toStage.sequence) {
            throw new HttpError(400, "Pickup must be a route stage before the destination", "BOOKING_STAGES_INVALID");
          }

          const activeBookings = await (tx as any).booking.findMany({
            where: {
              tripId,
              status: { in: ["HELD", "CONFIRMED"] },
              OR: [{ status: "CONFIRMED" }, { holdExpiresAt: { gt: now } }]
            },
            select: { seats: true, fromStageId: true, toStageId: true }
          });

          const segmentLoad = calculateSegmentLoad({
            stages: allStages,
            capacity: trip.vehicle.capacity,
            activeBookings,
            candidateFromStageId: input.fromStageId,
            candidateToStageId: input.toStageId
          });

          if (input.seats > segmentLoad.minAvailableAcrossJourney) {
            throw new HttpError(409, "Not enough seats available on this segment", "CAPACITY_EXCEEDED");
          }

          const fare = await resolveFare(tx, trip.routeId, input.fromStageId, input.toStageId, now);
          if (!fare) throw new HttpError(409, "No approved fare is active for this journey at the current time", "FARE_NOT_CONFIGURED");

          const passengerUser = await (tx as any).user.findUnique({ where: { phone: normalizedPassengerPhone } });
          if (!passengerUser || passengerUser.role !== "PASSENGER") {
            throw new HttpError(409, "Walk-in sales require an existing passenger account", "WALK_IN_PASSENGER_NOT_REGISTERED");
          }

          const reference = bookingReference();
          const booking = await (tx as any).booking.create({
            data: {
              reference,
              passengerId: passengerUser.id,
              tripId,
              seats: input.seats,
              idempotencyKey: input.idempotencyKey,
              fromStageId: input.fromStageId,
              toStageId: input.toStageId,
              fareAmountMinor: input.cashCollectedMinor ?? fare.amountMinor,
              currency: fare.currency,
              source: "WALK_IN_CASH",
              status: "CONFIRMED",
              confirmedAt: now
            }
          });

          // Record payment entry for cash collected
          await (tx as any).payment.create({
            data: {
              bookingId: booking.id,
              provider: "CASH",
              idempotencyKey: `CASH-${input.idempotencyKey}`,
              amountMinor: input.cashCollectedMinor ?? fare.amountMinor,
              currency: fare.currency,
              status: "VERIFIED",
              verifiedAt: now
            }
          });

          await recordAudit({
            actorId: req.auth!.userId,
            action: "BOOKING_WALK_IN_CREATED",
            entity: "Booking",
            entityId: booking.id,
            metadata: {
              saccoId,
              tripId,
              reference: booking.reference,
              seats: booking.seats,
              fareAmountMinor: fare.amountMinor,
              cashCollectedMinor: input.cashCollectedMinor ?? fare.amountMinor
            }
          }, tx);

          return { booking, idempotent: false };
        }, { isolationLevel: "Serializable" });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (!["P2002", "P2034"].includes(code ?? "") || attempt === 2) throw error;
      }
    }

    if (!result) throw new HttpError(503, "Walk-in booking could not be completed safely; please retry", "BOOKING_RETRY_REQUIRED");
    if (!result.idempotent) publishSaccoEvent(String(saccoId), "booking:updated", { booking: result.booking, tripId }, String(tripId));
    res.status(result.idempotent ? 200 : 201).json({ data: result.booking, idempotent: result.idempotent });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.post("/:bookingId/cancel", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    const bookingId = routeParam(req, "bookingId");
    const saccoId = routeParam(req, "saccoId");
    if (!bookingId || !saccoId || !req.auth) throw new HttpError(400, "Booking ID and authentication are required", "BOOKING_ID_REQUIRED");
    const booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: { trip: { select: { saccoId: true } } } });
    if (!booking) throw new HttpError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.trip.saccoId !== saccoId) throw new HttpError(403, "Booking does not belong to this SACCO", "BOOKING_SACCO_MISMATCH");
    const isPassenger = booking.passengerId === req.auth.userId;
    const isOperator = ["CREATOR", "SACCO_ADMIN", "DISPATCHER"].includes(req.auth.role);
    if (!isPassenger && !isOperator) throw new HttpError(403, "You cannot cancel this booking", "BOOKING_ACCESS_DENIED");
    if (!isPassenger && req.auth.role !== "CREATOR") {
      const membership = await prisma.membership.findUnique({
        where: { userId_saccoId: { userId: req.auth.userId, saccoId } },
        select: { status: true }
      });
      if (membership?.status !== "ACTIVE") throw new HttpError(403, "You are not an active member of this SACCO", "SACCO_ACCESS_DENIED");
    }
    if (["CANCELLED", "EXPIRED"].includes(booking.status)) return res.json({ data: booking });
    if (booking.status === "CONFIRMED") throw new HttpError(409, "Confirmed bookings require the refund policy", "BOOKING_REFUND_REQUIRED");
    const cancelled = await prisma.booking.update({ where: { id: booking.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    await recordAudit({
      actorId: req.auth.userId,
      action: "BOOKING_CANCELLED",
      entity: "Booking",
      entityId: cancelled.id,
      metadata: { saccoId, tripId: cancelled.tripId, reference: cancelled.reference, cancelledByRole: req.auth.role }
    });
    publishSaccoEvent(booking.trip.saccoId, "booking:updated", { booking: cancelled, tripId: booking.tripId }, booking.tripId);
    res.json({ data: cancelled });
  } catch (error) {
    next(error);
  }
});
