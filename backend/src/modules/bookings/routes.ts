import { randomBytes } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, requireRoles, type AuthenticatedRequest } from "../auth/middleware.js";
import { publishSaccoEvent } from "../../realtime/socket.js";
import { recordAudit } from "../audit/audit.js";
import { calculateSegmentLoad } from "./capacity.js";
import { chooseSeatNumbers, seatAvailability, validateSeatNumbers } from "./seats.js";
import { calculateRefund } from "./refunds.js";
import { recordPaymentSplitLedger, recordRefundSplitReversal } from "../finance/ledger.js";
import { bookingDetailInclude, passToken, toBookingDetail, toRefundSummary } from "./view.js";
import { normalizePhone } from "../payments/provider.js";
import { hashPassword } from "../auth/passwords.js";
import { buildTicketSms } from "../notifications/sms.js";
import { enqueueSms } from "../../jobs/outbox.js";

const seatNumbersSchema = z.array(z.number().int().min(1).max(200)).max(20).optional();

const createBookingSchema = z.object({
  seats: z.number().int().min(1).max(20),
  idempotencyKey: z.string().trim().min(16).max(128),
  fromStageId: z.string().min(1),
  toStageId: z.string().min(1),
  seatNumbers: seatNumbersSchema
});

const walkInBookingSchema = z.object({
  seats: z.number().int().min(1).max(20),
  idempotencyKey: z.string().trim().min(16).max(128),
  fromStageId: z.string().min(1),
  toStageId: z.string().min(1),
  seatNumbers: seatNumbersSchema,
  passengerPhone: z.string().min(9).max(20),
  passengerName: z.string().trim().min(2).max(60).optional(),
  cashCollectedMinor: z.number().int().nonnegative().optional()
});

const refundRequestSchema = z.object({
  reason: z.string().trim().max(500).optional()
});

const refundReviewSchema = z.object({
  status: z.enum(["APPROVED", "REJECTED", "PAID"]),
  note: z.string().trim().max(500).optional()
});

const transferSchema = z.object({
  targetTripId: z.string().min(1)
});

const OPERATOR_ROLES = ["CREATOR", "SACCO_ADMIN", "DISPATCHER"] as const;
const GATE_ROLES = ["CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR"] as const;

async function assertStaffAccess(req: AuthenticatedRequest, saccoId: string, roles: readonly string[]) {
  if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
  if (!roles.includes(req.auth.role)) throw new HttpError(403, "Insufficient permissions", "FORBIDDEN");
  if (req.auth.role === "CREATOR") return;
  const membership = await prisma.membership.findUnique({ where: { userId_saccoId: { userId: req.auth.userId, saccoId } }, select: { status: true } });
  if (membership?.status !== "ACTIVE") throw new HttpError(403, "You are not an active member of this SACCO", "SACCO_ACCESS_DENIED");
}

function assertBookingAccess(req: AuthenticatedRequest, booking: { passengerId: string }, saccoId: string, roles: readonly string[]) {
  if (booking.passengerId === req.auth?.userId) return Promise.resolve();
  return assertStaffAccess(req, saccoId, roles);
}

async function activeSeatBookings(tx: any, tripId: string, now: Date) {
  const bookings = await (tx as any).booking.findMany({
    where: { tripId, status: { in: ["HELD", "CONFIRMED"] }, OR: [{ status: "CONFIRMED" }, { holdExpiresAt: { gt: now } }] },
    select: { seats: true, fromStageId: true, toStageId: true, assignedSeats: { select: { seatNumber: true } } }
  });
  return bookings.map((booking: any) => ({
    seats: booking.seats,
    fromStageId: booking.fromStageId,
    toStageId: booking.toStageId,
    seatNumbers: booking.assignedSeats.map((seat: any) => seat.seatNumber)
  }));
}

function resolveSeatSelection(input: { seats: number; seatNumbers?: number[] | undefined }, capacity: number, availability: ReturnType<typeof seatAvailability>) {
  if (input.seatNumbers) {
    if (input.seatNumbers.length !== input.seats) throw new HttpError(400, "Select exactly as many seats as passengers", "SEAT_COUNT_MISMATCH");
    const problem = validateSeatNumbers(input.seatNumbers, capacity, availability.availableSeatNumbers);
    if (problem) throw new HttpError(409, problem, "SEAT_UNAVAILABLE");
    return input.seatNumbers;
  }
  const selected = chooseSeatNumbers(availability.availableSeatNumbers, input.seats);
  if (selected.length < input.seats) throw new HttpError(409, "Not enough specific seats are available on this segment", "SEAT_UNAVAILABLE");
  return selected;
}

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

bookingsRouter.get("/seats", authenticate, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const tripId = routeParam(req, "tripId");
    if (!saccoId || !tripId) throw new HttpError(400, "SACCO and trip IDs are required", "BOOKING_TARGET_REQUIRED");
    res.setHeader("Cache-Control", "no-store");

    const trip = await prisma.trip.findFirst({
      where: { id: tripId, saccoId },
      select: {
        id: true,
        status: true,
        vehicle: { select: { capacity: true } },
        route: { select: { stages: { select: { id: true, sequence: true }, orderBy: { sequence: "asc" } } } }
      }
    });
    if (!trip) throw new HttpError(404, "Trip not found", "TRIP_NOT_FOUND");
    const stages = trip.route.stages;
    const firstStage = stages[0];
    const lastStage = stages[stages.length - 1];
    if (!firstStage || !lastStage) throw new HttpError(409, "This route does not have enough stages for seat selection", "ROUTE_STAGES_INCOMPLETE");

    const fromStageId = typeof req.query.fromStageId === "string" && req.query.fromStageId ? req.query.fromStageId : firstStage.id;
    const toStageId = typeof req.query.toStageId === "string" && req.query.toStageId ? req.query.toStageId : lastStage.id;
    const fromSequence = stages.find((stage) => stage.id === fromStageId)?.sequence;
    const toSequence = stages.find((stage) => stage.id === toStageId)?.sequence;
    if (fromSequence === undefined || toSequence === undefined || fromSequence >= toSequence) {
      throw new HttpError(400, "Pickup must be a route stage before the destination", "BOOKING_STAGES_INVALID");
    }

    const now = new Date();
    await prisma.booking.updateMany({ where: { tripId, status: "HELD", holdExpiresAt: { lte: now } }, data: { status: "EXPIRED" } });
    const bookings = await activeSeatBookings(prisma, tripId, now);
    const availability = seatAvailability({
      capacity: trip.vehicle.capacity,
      stages,
      bookings,
      fromStageId,
      toStageId
    });
    const occupied = new Set(availability.occupiedSeatNumbers);

    res.json({
      data: {
        tripId,
        capacity: trip.vehicle.capacity,
        fromStageId,
        toStageId,
        asOf: now.toISOString(),
        seats: Array.from({ length: trip.vehicle.capacity }, (_, index) => {
          const seatNumber = index + 1;
          return { seatNumber, status: occupied.has(seatNumber) ? "OCCUPIED" : "AVAILABLE" };
        }),
        availableSeatNumbers: availability.availableSeatNumbers,
        occupiedSeatNumbers: availability.occupiedSeatNumbers,
        availableSeats: availability.availableSeats,
        unassignedSeats: availability.unassignedSeats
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
      const existing = await (tx as any).booking.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: { assignedSeats: { select: { seatNumber: true } } } });
      if (existing) {
        if (existing.passengerId !== req.auth!.userId || existing.tripId !== tripId) throw new HttpError(409, "Idempotency key is already used", "BOOKING_IDEMPOTENCY_REUSED");
        return { booking: { ...existing, seatNumbers: existing.assignedSeats.map((seat: any) => seat.seatNumber) }, idempotent: true };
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

      const seatBookings = await activeSeatBookings(tx, tripId, now);
      const activeBookings = seatBookings.map((booking: { seats: number; fromStageId: string | null; toStageId: string | null }) => ({
        seats: booking.seats,
        fromStageId: booking.fromStageId,
        toStageId: booking.toStageId
      }));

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
      const seatNumbers = resolveSeatSelection(input, trip.vehicle.capacity, seatAvailability({
        capacity: trip.vehicle.capacity,
        stages: allStages,
        bookings: seatBookings,
        fromStageId: input.fromStageId,
        toStageId: input.toStageId
      }));
      const holdExpiresAt = new Date(now.getTime() + HOLD_MINUTES * 60_000);
      const booking = await (tx as any).booking.create({
        data: {
          reference: bookingReference(),
          passengerId: req.auth!.userId,
          tripId,
          seats: input.seats,
          idempotencyKey: input.idempotencyKey,
          fromStageId: input.fromStageId,
          toStageId: input.toStageId,
          fareAmountMinor: fare.amountMinor,
          currency: fare.currency,
          status: "HELD",
          holdExpiresAt,
          assignedSeats: { create: seatNumbers.map((seatNumber) => ({ tripId, seatNumber })) }
        }
      });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "BOOKING_CREATED",
        entity: "Booking",
        entityId: booking.id,
        metadata: { saccoId, tripId, reference: booking.reference, seats: booking.seats, seatNumbers, fareAmountMinor: fare.amountMinor }
      }, tx);
      return { booking: { ...booking, seatNumbers }, idempotent: false };
        }, { isolationLevel: "Serializable", maxWait: 30_000, timeout: 30_000 });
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

bookingsRouter.post("/walk-in", authenticate, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "DRIVER", "RELIEF_DRIVER"), validate(walkInBookingSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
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

    // A driver selling without a conductor may only sell on the trip or vehicle
    // they are actually running, never on another crew's trip.
    if (req.auth.role === "DRIVER" || req.auth.role === "RELIEF_DRIVER") {
      const driver = await prisma.driver.findUnique({ where: { userId: req.auth.userId }, select: { id: true } });
      if (!driver) throw new HttpError(403, "No driver profile is linked to this account", "DRIVER_NOT_FOUND");
      const assignedTrip = await prisma.trip.findFirst({
        where: {
          id: tripId,
          saccoId,
          ...(req.auth.role === "DRIVER"
            ? { driverId: driver.id }
            : { vehicle: { assignments: { some: { driverId: driver.id } } } })
        },
        select: { id: true }
      });
      if (!assignedTrip) throw new HttpError(403, "You can only sell tickets on your assigned trip", "WALK_IN_TRIP_NOT_ASSIGNED");
    }

    const input = walkInBookingSchema.parse(req.body);
    let normalizedPassengerPhone: string;
    try {
      normalizedPassengerPhone = normalizePhone(input.passengerPhone);
    } catch {
      throw new HttpError(400, "A valid Kenyan passenger phone is required", "WALK_IN_PASSENGER_PHONE_INVALID");
    }
    let result: { booking: any; boardingPass: { token: string; status: string } | null; receiptSms: { to: string; text: string; dedupeKey: string } | null; idempotent: boolean } | undefined;
    let walkInPasswordHash: Promise<string> | null = null;
    const usableWalkInPassword = () => (walkInPasswordHash ??= hashPassword(randomBytes(24).toString("base64url")));

    for (let attempt = 0; attempt < 3 && !result; attempt += 1) {
      try {
        result = await prisma.$transaction(async (tx: any) => {
          const existing = await (tx as any).booking.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: { assignedSeats: { select: { seatNumber: true } }, boardingPass: true }
          });
          if (existing) {
            if (existing.tripId !== tripId) throw new HttpError(409, "Idempotency key is already used for another trip", "BOOKING_IDEMPOTENCY_REUSED");
            const pass = existing.boardingPass ?? await (tx as any).boardingPass.create({ data: { bookingId: existing.id, tripId } });
            return {
              booking: { ...existing, seatNumbers: existing.assignedSeats.map((seat: any) => seat.seatNumber) },
              boardingPass: { token: passToken(pass), status: pass.status },
              receiptSms: null,
              idempotent: true
            };
          }

          const now = new Date();
          await (tx as any).booking.updateMany({ where: { tripId, status: "HELD", holdExpiresAt: { lte: now } }, data: { status: "EXPIRED" } });

          const trip = await tx.trip.findFirst({
            where: { id: tripId, saccoId },
            select: {
              id: true,
              routeId: true,
              status: true,
              scheduledAt: true,
              vehicle: { select: { capacity: true, ownerId: true, plateNumber: true } },
              sacco: { select: { name: true } }
            }
          });
          if (!trip || ["COMPLETED", "CANCELLED"].includes(trip.status)) {
            throw new HttpError(409, "Trip is not accepting walk-in passengers", "TRIP_NOT_BOOKABLE");
          }

          const allStages = await tx.stage.findMany({
            where: { routeId: trip.routeId },
            select: { id: true, sequence: true, name: true },
            orderBy: { sequence: "asc" }
          });
          const fromStage = allStages.find((stage: { id: string }) => stage.id === input.fromStageId);
          const toStage = allStages.find((stage: { id: string }) => stage.id === input.toStageId);
          if (!fromStage || !toStage || fromStage.sequence >= toStage.sequence) {
            throw new HttpError(400, "Pickup must be a route stage before the destination", "BOOKING_STAGES_INVALID");
          }

          const seatBookings = await activeSeatBookings(tx, tripId, now);
          const activeBookings = seatBookings.map((booking: { seats: number; fromStageId: string | null; toStageId: string | null }) => ({
            seats: booking.seats,
            fromStageId: booking.fromStageId,
            toStageId: booking.toStageId
          }));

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

          const seatNumbers = resolveSeatSelection(input, trip.vehicle.capacity, seatAvailability({
            capacity: trip.vehicle.capacity,
            stages: allStages,
            bookings: seatBookings,
            fromStageId: input.fromStageId,
            toStageId: input.toStageId
          }));

          let passengerUser = await (tx as any).user.findFirst({
            where: { phone: { in: [normalizedPassengerPhone, `+${normalizedPassengerPhone}`] } },
            select: { id: true, role: true }
          });
          if (passengerUser && passengerUser.role !== "PASSENGER") {
            throw new HttpError(409, "That phone belongs to a staff account. Use the passenger's own number.", "WALK_IN_PASSENGER_NOT_ELIGIBLE");
          }
          if (!passengerUser) {
            // Most matatu passengers are not app users yet. The conductor sells to
            // them anyway and the phone number becomes their passenger identity.
            passengerUser = await (tx as any).user.create({
              data: {
                phone: `+${normalizedPassengerPhone}`,
                displayName: input.passengerName?.trim() || "Walk-in passenger",
                role: "PASSENGER",
                passwordHash: await usableWalkInPassword()
              },
              select: { id: true, role: true }
            });
            await recordAudit({
              actorId: req.auth!.userId,
              action: "WALK_IN_PASSENGER_CREATED",
              entity: "User",
              entityId: passengerUser.id,
              metadata: { saccoId, tripId }
            }, tx);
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
              confirmedAt: now,
              assignedSeats: { create: seatNumbers.map((seatNumber) => ({ tripId, seatNumber })) }
            }
          });

          // Record payment entry for cash collected and accrue the same revenue
          // split as an M-Pesa sale, so the owner balance covers counter cash.
          const cashPayment = await (tx as any).payment.create({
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
          await recordPaymentSplitLedger(tx, {
            saccoId,
            paymentId: cashPayment.id,
            tripId,
            vehicleOwnerUserId: trip.vehicle.ownerId ?? null,
            grossAmountMinor: cashPayment.amountMinor,
            currency: fare.currency,
            reference: booking.reference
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
              seatNumbers,
              fareAmountMinor: fare.amountMinor,
              cashCollectedMinor: input.cashCollectedMinor ?? fare.amountMinor
            }
          }, tx);

          // The boarding pass is the receipt the conductor checks at the door.
          const boardingPass = await (tx as any).boardingPass.create({ data: { bookingId: booking.id, tripId } });
          return {
            booking: { ...booking, seatNumbers },
            boardingPass: { token: passToken(boardingPass), status: boardingPass.status },
            receiptSms: {
              to: normalizedPassengerPhone,
              text: buildTicketSms({
                saccoName: trip.sacco.name,
                bookingReference: booking.reference,
                routeOrigin: fromStage.name,
                routeDestination: toStage.name,
                plateNumber: trip.vehicle.plateNumber,
                departureTime: new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Nairobi" }),
                seats: booking.seats,
                amountMinor: input.cashCollectedMinor ?? fare.amountMinor,
                currency: fare.currency
              }),
              dedupeKey: `walkin-receipt:${booking.id}`
            },
            idempotent: false
          };
        }, { isolationLevel: "Serializable", maxWait: 30_000, timeout: 30_000 });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (!["P2002", "P2034"].includes(code ?? "") || attempt === 2) throw error;
      }
    }

    if (!result) throw new HttpError(503, "Walk-in booking could not be completed safely; please retry", "BOOKING_RETRY_REQUIRED");
    if (!result.idempotent) publishSaccoEvent(String(saccoId), "booking:updated", { booking: result.booking, tripId }, String(tripId));
    if (result.receiptSms) {
      // A missing SMS must not fail a paid sale; the conductor still has the receipt.
      try {
        await enqueueSms({ to: result.receiptSms.to, message: result.receiptSms.text, dedupeKey: result.receiptSms.dedupeKey });
      } catch (error) {
        console.error(`[Bookings] Walk-in receipt SMS not queued (${error instanceof Error ? error.name : "UNKNOWN"}) for booking ${result.booking.id}.`);
      }
    }
    res.status(result.idempotent ? 200 : 201).json({ data: result.booking, boardingPass: result.boardingPass, idempotent: result.idempotent });
  } catch (error) {
    next(error);
  }
});

async function loadBookingDetail(bookingId: string, saccoId: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: bookingDetailInclude });
  if (!booking || booking.trip.saccoId !== saccoId) throw new HttpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  return booking;
}

bookingsRouter.get("/:bookingId", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const bookingId = routeParam(req, "bookingId");
    if (!saccoId || !bookingId) throw new HttpError(400, "SACCO and booking IDs are required", "BOOKING_ID_REQUIRED");
    const booking = await loadBookingDetail(bookingId, saccoId);
    await assertBookingAccess(req, booking, saccoId, GATE_ROLES);
    res.json({ data: toBookingDetail(booking) });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.post("/:bookingId/pass", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const bookingId = routeParam(req, "bookingId");
    if (!saccoId || !bookingId) throw new HttpError(400, "SACCO and booking IDs are required", "BOOKING_ID_REQUIRED");
    const booking = await loadBookingDetail(bookingId, saccoId);
    await assertBookingAccess(req, booking, saccoId, GATE_ROLES);
    if (booking.status !== "CONFIRMED") throw new HttpError(409, "A boarding pass is issued only after the booking is confirmed", "BOOKING_NOT_CONFIRMED");
    if (booking.trip.status === "CANCELLED") throw new HttpError(409, "This trip was cancelled", "TRIP_CANCELLED");

    const pass = await prisma.boardingPass.upsert({
      where: { bookingId: booking.id },
      create: { bookingId: booking.id, tripId: booking.tripId },
      update: {}
    });
    if (pass.status === "REVOKED") throw new HttpError(409, "This boarding pass was revoked", "BOARDING_PASS_REVOKED");
    res.json({
      data: {
        status: pass.status,
        issuedAt: pass.issuedAt.toISOString(),
        usedAt: pass.usedAt?.toISOString() ?? null,
        usedByUserId: pass.usedByUserId,
        token: passToken(pass)
      }
    });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.post("/:bookingId/refund", authenticate, validate(refundRequestSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const bookingId = routeParam(req, "bookingId");
    if (!saccoId || !bookingId) throw new HttpError(400, "SACCO and booking IDs are required", "BOOKING_ID_REQUIRED");
    const booking = await loadBookingDetail(bookingId, saccoId);
    await assertBookingAccess(req, booking, saccoId, OPERATOR_ROLES);
    if (booking.status !== "CONFIRMED") throw new HttpError(409, "Only confirmed bookings can be refunded", "BOOKING_NOT_REFUNDABLE");
    if (booking.assignedSeats.some((seat) => seat.boardedAt !== null)) {
      throw new HttpError(409, "This passenger has already boarded, so the booking is no longer refundable", "BOOKING_ALREADY_BOARDED");
    }

    const now = new Date();
    const decision = calculateRefund({ fareAmountMinor: booking.fareAmountMinor, scheduledAt: booking.trip.scheduledAt, tripStatus: booking.trip.status, now });
    if (decision.policy === "NONE") throw new HttpError(409, decision.explanation, "REFUND_NOT_AVAILABLE");

    const input = refundRequestSchema.parse(req.body);
    const refund = await prisma.$transaction(async (tx: any) => {
      const existing = await (tx as any).refund.findFirst({ where: { bookingId: booking.id, status: { in: ["REQUESTED", "APPROVED", "PAID"] } }, select: { id: true } });
      if (existing) throw new HttpError(409, "A refund is already open for this booking", "REFUND_EXISTS");
      const claimed = await (tx as any).booking.updateMany({ where: { id: booking.id, status: "CONFIRMED" }, data: { status: "CANCELLED", cancelledAt: now } });
      if (claimed.count !== 1) throw new HttpError(409, "This booking is no longer refundable", "BOOKING_NOT_REFUNDABLE");
      await (tx as any).boardingPass.updateMany({ where: { bookingId: booking.id, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: now } });
      const created = await (tx as any).refund.create({
        data: {
          bookingId: booking.id,
          tripId: booking.tripId,
          requestedByUserId: req.auth!.userId,
          amountMinor: decision.amountMinor,
          currency: booking.currency,
          policy: decision.policy,
          reason: input.reason ?? decision.explanation,
          status: "REQUESTED"
        }
      });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "BOOKING_REFUND_REQUESTED",
        entity: "Refund",
        entityId: created.id,
        metadata: { saccoId, bookingId: booking.id, tripId: booking.tripId, policy: decision.policy, amountMinor: decision.amountMinor }
      }, tx);
      return created;
    }, { isolationLevel: "Serializable" });

    publishSaccoEvent(saccoId, "booking:updated", { bookingId: booking.id, tripId: booking.tripId, status: "CANCELLED", refundStatus: refund.status }, booking.tripId);
    res.status(201).json({ data: { refund: toRefundSummary(refund), explanation: decision.explanation } });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.patch("/:bookingId/refund/:refundId", authenticate, requireRoles(...OPERATOR_ROLES), validate(refundReviewSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const bookingId = routeParam(req, "bookingId");
    const refundId = routeParam(req, "refundId");
    if (!saccoId || !bookingId || !refundId) throw new HttpError(400, "SACCO, booking, and refund IDs are required", "REFUND_ID_REQUIRED");
    await assertStaffAccess(req, saccoId, OPERATOR_ROLES);
    const input = refundReviewSchema.parse(req.body);
    const existing = await prisma.refund.findFirst({ where: { id: refundId, bookingId, tripId: { in: (await prisma.trip.findMany({ where: { saccoId }, select: { id: true } })).map((trip) => trip.id) } } });
    if (!existing) throw new HttpError(404, "Refund not found", "REFUND_NOT_FOUND");
    const allowed: Record<string, string[]> = { REQUESTED: ["APPROVED", "REJECTED"], APPROVED: ["PAID"] };
    if (!allowed[existing.status]?.includes(input.status)) throw new HttpError(409, `Refund cannot move from ${existing.status} to ${input.status}`, "REFUND_TRANSITION_INVALID");

    const now = new Date();
    const updated = await prisma.$transaction(async (tx: any) => {
      // Claim the current status so two reviewers cannot both settle the same
      // refund and post the ledger reversal twice.
      const claimed = await (tx as any).refund.updateMany({
        where: { id: existing.id, status: existing.status },
        data: {
          status: input.status,
          reviewedByUserId: req.auth!.userId,
          reviewedAt: now,
          ...(input.status === "PAID" ? { paidAt: now } : {}),
          ...(input.note ? { reason: existing.reason ? `${existing.reason} · ${input.note}` : input.note } : {})
        }
      });
      if (claimed.count !== 1) throw new HttpError(409, "This refund was already reviewed", "REFUND_TRANSITION_INVALID");
      if (input.status === "PAID") {
        await recordRefundSplitReversal(tx, { saccoId, bookingId, refundAmountMinor: existing.amountMinor });
        await (tx as any).payment.updateMany({ where: { bookingId, status: "VERIFIED" }, data: { status: "REFUNDED", refundedAt: now } });
      }
      const refund = await (tx as any).refund.findUniqueOrThrow({ where: { id: existing.id } });
      await recordAudit({
        actorId: req.auth!.userId,
        action: `BOOKING_REFUND_${input.status}`,
        entity: "Refund",
        entityId: refund.id,
        metadata: { saccoId, bookingId, amountMinor: refund.amountMinor, policy: refund.policy, note: input.note ?? null }
      }, tx);
      return refund;
    });
    res.json({ data: toRefundSummary(updated) });
  } catch (error) {
    next(error);
  }
});

bookingsRouter.post("/:bookingId/transfer", authenticate, validate(transferSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const bookingId = routeParam(req, "bookingId");
    if (!saccoId || !bookingId) throw new HttpError(400, "SACCO and booking IDs are required", "BOOKING_ID_REQUIRED");
    const booking = await loadBookingDetail(bookingId, saccoId);
    await assertBookingAccess(req, booking, saccoId, OPERATOR_ROLES);
    if (booking.status !== "CONFIRMED") throw new HttpError(409, "Only confirmed bookings can be transferred", "BOOKING_NOT_TRANSFERABLE");
    if (!["SCHEDULED", "BOARDING"].includes(booking.trip.status)) throw new HttpError(409, "The original trip has already departed", "TRIP_NOT_TRANSFERABLE");

    const input = transferSchema.parse(req.body);
    if (input.targetTripId === booking.tripId) throw new HttpError(409, "Choose a different trip to transfer to", "TRANSFER_SAME_TRIP");
    const { fromStageId, toStageId } = booking;
    if (!fromStageId || !toStageId) throw new HttpError(409, "Transfers require a booking with explicit pickup and destination stages", "TRANSFER_STAGES_REQUIRED");
    const now = new Date();

    let transferred: any;
    for (let attempt = 0; attempt < 3 && !transferred; attempt += 1) {
      try {
        transferred = await prisma.$transaction(async (tx: any) => {
          const target = await (tx as any).trip.findFirst({
            where: { id: input.targetTripId, saccoId },
            select: {
              id: true,
              routeId: true,
              status: true,
              scheduledAt: true,
              vehicle: { select: { capacity: true } },
              route: { select: { stages: { select: { id: true, sequence: true }, orderBy: { sequence: "asc" } } } }
            }
          });
          if (!target) throw new HttpError(404, "Target trip not found", "TRIP_NOT_FOUND");
          if (target.routeId !== booking.trip.route.id) throw new HttpError(409, "Transfers are allowed only to the same route", "TRANSFER_ROUTE_MISMATCH");
          if (!["SCHEDULED", "BOARDING"].includes(target.status)) throw new HttpError(409, "The target trip is not accepting transfers", "TRIP_NOT_TRANSFERABLE");
          if (target.scheduledAt.getTime() <= now.getTime()) throw new HttpError(409, "The target trip has already departed", "TRIP_NOT_TRANSFERABLE");

          const fare = await resolveFare(tx, target.routeId, fromStageId, toStageId, now);
          if (!fare) throw new HttpError(409, "No approved fare is active for the target trip", "FARE_NOT_CONFIGURED");
          if (fare.amountMinor !== booking.fareAmountMinor || fare.currency !== booking.currency) {
            throw new HttpError(409, "The target trip has a different fare. Refund this booking and book again instead.", "FARE_DIFFERENCE_REQUIRES_REBOOKING");
          }

          await (tx as any).booking.updateMany({ where: { tripId: target.id, status: "HELD", holdExpiresAt: { lte: now } }, data: { status: "EXPIRED" } });
          const targetBookings = await activeSeatBookings(tx, target.id, now);
          const availability = seatAvailability({
            capacity: target.vehicle.capacity,
            stages: target.route.stages,
            bookings: targetBookings,
            fromStageId,
            toStageId
          });
          const currentSeats = booking.assignedSeats.map((seat: any) => seat.seatNumber);
          const keepCurrent = currentSeats.length === booking.seats && validateSeatNumbers(currentSeats, target.vehicle.capacity, availability.availableSeatNumbers) === null;
          const seatNumbers = keepCurrent ? currentSeats : chooseSeatNumbers(availability.availableSeatNumbers, booking.seats);
          if (seatNumbers.length < booking.seats) throw new HttpError(409, "The target trip does not have enough seats for this booking", "CAPACITY_EXCEEDED");

          await (tx as any).booking.update({ where: { id: booking.id }, data: { tripId: target.id } });
          await (tx as any).bookingSeat.deleteMany({ where: { bookingId: booking.id } });
          await (tx as any).bookingSeat.createMany({ data: seatNumbers.map((seatNumber: number) => ({ bookingId: booking.id, tripId: target.id, seatNumber })) });
          await (tx as any).boardingPass.updateMany({
            where: { bookingId: booking.id },
            data: { tripId: target.id, status: "ACTIVE", usedAt: null, usedByUserId: null, revokedAt: null, issuedAt: now }
          });
          await recordAudit({
            actorId: req.auth!.userId,
            action: "BOOKING_TRANSFERRED",
            entity: "Booking",
            entityId: booking.id,
            metadata: { saccoId, fromTripId: booking.tripId, toTripId: target.id, seatNumbers, actorRole: req.auth!.role }
          }, tx);
          return { targetTripId: target.id, seatNumbers };
        }, { isolationLevel: "Serializable" });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (!["P2002", "P2034"].includes(code ?? "") || attempt === 2) throw error;
      }
    }
    if (!transferred) throw new HttpError(503, "Transfer could not be completed safely; please retry", "TRANSFER_RETRY_REQUIRED");

    const updated = await loadBookingDetail(booking.id, saccoId);
    publishSaccoEvent(saccoId, "booking:updated", { bookingId: booking.id, fromTripId: booking.tripId, tripId: transferred.targetTripId, seatNumbers: transferred.seatNumbers }, transferred.targetTripId);
    res.json({ data: toBookingDetail(updated) });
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
    // Claim only a live hold: a payment confirmation may have flipped the
    // booking to CONFIRMED after the read above, and cancelling that would
    // strand a verified payment without a refund.
    const claimed = await prisma.booking.updateMany({ where: { id: booking.id, status: "HELD" }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    if (claimed.count !== 1) throw new HttpError(409, "This booking changed status and can no longer be cancelled as a hold", "BOOKING_STATUS_CONFLICT");
    const cancelled = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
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
