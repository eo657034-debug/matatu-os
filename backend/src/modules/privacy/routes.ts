import { randomBytes } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { encryptField } from "../../security/fieldCrypto.js";
import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { authenticate, requireRoles, type AuthenticatedRequest } from "../auth/middleware.js";
import { recordAudit } from "../audit/audit.js";
import type { PassengerDataExport } from "@matatu/shared-types";

const erasureSchema = z.object({
  password: z.string().min(8).max(128),
  confirmation: z.literal("DELETE")
});

const RETENTION_NOTICE =
  "Financial and travel records (bookings, payments, ledger entries, refunds and payouts) are kept after account deletion because SACCOs must keep business records for accounting, tax and dispute purposes. Your name, phone number and other profile details are removed from the account, and payment phone numbers and rating comments are cleared.";

export const privacyRouter: Router = Router();

privacyRouter.get("/data-export", authenticate, requireRoles("PASSENGER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const userId = req.auth.userId;
    const [profile, bookings, ratings, incidents, sessions] = await Promise.all([
      prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { id: true, displayName: true, phone: true, role: true, createdAt: true }
      }),
      prisma.booking.findMany({
        where: { passengerId: userId },
        orderBy: { createdAt: "desc" },
        include: {
          trip: {
            select: {
              scheduledAt: true,
              status: true,
              route: { select: { name: true, origin: true, destination: true } },
              vehicle: { select: { plateNumber: true } },
              sacco: { select: { name: true } }
            }
          },
          payments: { select: { provider: true, providerRef: true, amountMinor: true, currency: true, status: true, createdAt: true, verifiedAt: true, refundedAt: true } },
          refunds: { select: { status: true, amountMinor: true, currency: true, policy: true, reason: true, requestedAt: true, reviewedAt: true, paidAt: true } },
          assignedSeats: { select: { seatNumber: true, boardedAt: true } },
          boardingPass: { select: { status: true, issuedAt: true, usedAt: true } },
          rating: { select: { stars: true, comment: true, createdAt: true } }
        }
      }),
      prisma.driverRating.findMany({
        where: { passengerId: userId },
        orderBy: { createdAt: "desc" },
        select: {
          stars: true,
          comment: true,
          createdAt: true,
          trip: { select: { scheduledAt: true, route: { select: { name: true } } } }
        }
      }),
      prisma.incidentReport.findMany({
        where: { reporterId: userId },
        orderBy: { createdAt: "desc" },
        select: {
          category: true,
          severity: true,
          status: true,
          description: true,
          latitude: true,
          longitude: true,
          resolution: true,
          createdAt: true,
          resolvedAt: true
        }
      }),
      prisma.session.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, expiresAt: true, revokedAt: true }
      })
    ]);

    const data: PassengerDataExport = {
      generatedAt: new Date().toISOString(),
      subject: {
        id: profile.id,
        displayName: profile.displayName,
        phone: profile.phone,
        role: profile.role,
        createdAt: profile.createdAt.toISOString()
      },
      bookings: bookings.map((booking) => ({
        reference: booking.reference,
        status: booking.status,
        source: booking.source,
        seats: booking.seats,
        fareAmountMinor: booking.fareAmountMinor,
        currency: booking.currency,
        createdAt: booking.createdAt.toISOString(),
        confirmedAt: booking.confirmedAt?.toISOString() ?? null,
        cancelledAt: booking.cancelledAt?.toISOString() ?? null,
        trip: {
          scheduledAt: booking.trip.scheduledAt.toISOString(),
          status: booking.trip.status,
          route: booking.trip.route.name,
          origin: booking.trip.route.origin,
          destination: booking.trip.route.destination,
          sacco: booking.trip.sacco.name,
          vehiclePlate: booking.trip.vehicle.plateNumber
        },
        seatsAssigned: booking.assignedSeats.map((seat) => ({
          seatNumber: seat.seatNumber,
          boardedAt: seat.boardedAt?.toISOString() ?? null
        })),
        boardingPass: booking.boardingPass
          ? {
              status: booking.boardingPass.status,
              issuedAt: booking.boardingPass.issuedAt.toISOString(),
              usedAt: booking.boardingPass.usedAt?.toISOString() ?? null
            }
          : null,
        payments: booking.payments.map((payment) => ({
          provider: payment.provider,
          reference: payment.providerRef,
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          status: payment.status,
          createdAt: payment.createdAt.toISOString(),
          verifiedAt: payment.verifiedAt?.toISOString() ?? null,
          refundedAt: payment.refundedAt?.toISOString() ?? null
        })),
        refunds: booking.refunds.map((refund) => ({
          status: refund.status,
          amountMinor: refund.amountMinor,
          currency: refund.currency,
          policy: refund.policy,
          reason: refund.reason,
          requestedAt: refund.requestedAt.toISOString(),
          reviewedAt: refund.reviewedAt?.toISOString() ?? null,
          paidAt: refund.paidAt?.toISOString() ?? null
        })),
        rating: booking.rating ? { stars: booking.rating.stars, comment: booking.rating.comment, createdAt: booking.rating.createdAt.toISOString() } : null
      })),
      ratings: ratings.map((rating) => ({
        stars: rating.stars,
        comment: rating.comment,
        createdAt: rating.createdAt.toISOString(),
        route: rating.trip.route.name,
        tripScheduledAt: rating.trip.scheduledAt.toISOString()
      })),
      incidents: incidents.map((incident) => ({
        category: incident.category,
        severity: incident.severity,
        status: incident.status,
        description: incident.description,
        latitude: incident.latitude,
        longitude: incident.longitude,
        resolution: incident.resolution,
        createdAt: incident.createdAt.toISOString(),
        resolvedAt: incident.resolvedAt?.toISOString() ?? null
      })),
      sessions: sessions.map((session) => ({
        createdAt: session.createdAt.toISOString(),
        expiresAt: session.expiresAt.toISOString(),
        revokedAt: session.revokedAt?.toISOString() ?? null
      })),
      retentionNotice: RETENTION_NOTICE
    };

    await recordAudit({
      actorId: userId,
      action: "PASSENGER_DATA_EXPORTED",
      entity: "User",
      entityId: userId,
      metadata: {
        bookings: data.bookings.length,
        payments: data.bookings.reduce((total, booking) => total + booking.payments.length, 0),
        ratings: data.ratings.length,
        incidents: data.incidents.length
      }
    });

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", 'attachment; filename="matatu-data-export.json"');
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

privacyRouter.post("/erasure", authenticate, requireRoles("PASSENGER"), validate(erasureSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const userId = req.auth.userId;
    const { password } = erasureSchema.parse(req.body);
    const now = new Date();

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, passwordHash: true, phoneHash: true } });
    if (!user) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    if (!(await verifyPassword(password, user.passwordHash))) {
      await recordAudit({ actorId: userId, action: "PASSENGER_ERASURE_REJECTED", entity: "User", entityId: userId, metadata: { reason: "PASSWORD_MISMATCH" } });
      throw new HttpError(401, "The password is not correct. Your account was not changed.", "ERASURE_PASSWORD_INVALID");
    }

    const [activeHold, pendingPayment, openRefund, activeTripBooking] = await Promise.all([
      prisma.booking.count({ where: { passengerId: userId, status: "HELD", holdExpiresAt: { gt: now } } }),
      prisma.payment.count({ where: { booking: { passengerId: userId }, status: "PENDING" } }),
      prisma.refund.count({ where: { booking: { passengerId: userId }, status: { in: ["REQUESTED", "APPROVED"] } } }),
      prisma.booking.findFirst({
        where: { passengerId: userId, status: "CONFIRMED", trip: { status: { in: ["BOARDING", "IN_TRANSIT"] } } },
        select: { reference: true }
      })
    ]);

    if (activeTripBooking) {
      throw new HttpError(
        409,
        `Your trip is still under way (booking ${activeTripBooking.reference}). Delete your account after the trip ends so the crew keeps an accurate passenger list.`,
        "ERASURE_BLOCKED_ACTIVE_TRIP"
      );
    }
    if (pendingPayment > 0) {
      throw new HttpError(409, "A payment for one of your bookings is still being confirmed. Wait for it to settle, then try again.", "ERASURE_BLOCKED_PENDING_PAYMENT");
    }
    if (openRefund > 0) {
      throw new HttpError(409, "A refund on one of your bookings is still open. Wait for it to be paid, then try again.", "ERASURE_BLOCKED_OPEN_REFUND");
    }
    if (activeHold > 0) {
      throw new HttpError(409, "You have a seat on hold. Let the hold expire or cancel the booking, then try again.", "ERASURE_BLOCKED_ACTIVE_HOLD");
    }

    const randomPassword = randomBytes(32).toString("hex");
    const tombstonePhone = `deleted-${userId}`;

    const result = await prisma.$transaction(async (tx) => {
      const paymentIds = (await tx.payment.findMany({ where: { booking: { passengerId: userId } }, select: { id: true } })).map((payment) => payment.id);
      if (paymentIds.length > 0) {
        await tx.outboxMessage.deleteMany({ where: { dedupeKey: { in: paymentIds.map((paymentId) => `ticket-sms:${paymentId}`) } } });
      }
      const anonymizedPayments = await tx.payment.updateMany({ where: { booking: { passengerId: userId } }, data: { phone: null } });
      const anonymizedRatings = await tx.driverRating.updateMany({ where: { passengerId: userId }, data: { comment: null } });
      const revokedSessions = await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
      await tx.mfaFactor.deleteMany({ where: { userId } });
      await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
      await tx.stepUpGrant.deleteMany({ where: { userId } });
      await tx.user.update({
        where: { id: userId },
        data: {
          displayName: "Deleted passenger",
          phone: encryptField(tombstonePhone),
          phoneHash: null,
          passwordHash: await hashPassword(randomPassword)
        }
      });
      const retainedBookings = await tx.booking.count({ where: { passengerId: userId } });
      const retainedPayments = await tx.payment.count({ where: { booking: { passengerId: userId } } });
      await recordAudit(
        {
          actorId: userId,
          action: "PASSENGER_ACCOUNT_ERASED",
          entity: "User",
          entityId: userId,
          metadata: {
            retainedBookings,
            retainedPayments,
            anonymizedPayments: anonymizedPayments.count,
            anonymizedRatings: anonymizedRatings.count,
            revokedSessions: revokedSessions.count
          }
        },
        tx
      );
      return { retainedBookings, retainedPayments };
    }, { maxWait: 30_000, timeout: 30_000 });

    res.setHeader("Cache-Control", "no-store");
    res.json({
      data: {
        erasedAt: now.toISOString(),
        retainedBookings: result.retainedBookings,
        retainedPayments: result.retainedPayments,
        message: "Your account has been deleted. Your profile details were removed and every signed-in device was signed out. Booking and payment amounts are kept as financial records, without your phone number."
      }
    });
  } catch (error) {
    next(error);
  }
});
