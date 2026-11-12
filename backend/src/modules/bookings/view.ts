import type { BookingDetail, BookingRefundSummary } from "@matatu/shared-types";
import { issueBoardingToken } from "./boardingPass.js";

export const bookingDetailInclude = {
  trip: { select: { id: true, saccoId: true, status: true, scheduledAt: true, route: { select: { id: true, name: true, origin: true, destination: true, stages: { select: { id: true, name: true, sequence: true }, orderBy: { sequence: "asc" as const } } } }, vehicle: { select: { fleetNumber: true, plateNumber: true } } } },
  assignedSeats: { orderBy: { seatNumber: "asc" as const } },
  boardingPass: true,
  rating: { select: { stars: true, createdAt: true } },
  refunds: { orderBy: { requestedAt: "desc" as const } }
} as const;

export function passToken(pass: { bookingId: string; tripId: string; issuedAt: Date }) {
  return issueBoardingToken({
    bookingId: pass.bookingId,
    tripId: pass.tripId,
    issuedAtSeconds: Math.floor(pass.issuedAt.getTime() / 1000)
  });
}

export function toRefundSummary(refund: any): BookingRefundSummary {
  return {
    id: refund.id,
    status: refund.status,
    amountMinor: refund.amountMinor,
    currency: refund.currency,
    policy: refund.policy,
    reason: refund.reason,
    requestedAt: refund.requestedAt.toISOString(),
    reviewedAt: refund.reviewedAt?.toISOString() ?? null,
    paidAt: refund.paidAt?.toISOString() ?? null
  };
}

export function toBookingDetail(booking: any): BookingDetail {
  return {
    id: booking.id,
    reference: booking.reference,
    passengerId: booking.passengerId,
    tripId: booking.tripId,
    seats: booking.seats,
    source: booking.source,
    status: booking.status,
    holdExpiresAt: booking.holdExpiresAt?.toISOString() ?? null,
    fareAmountMinor: booking.fareAmountMinor,
    currency: booking.currency,
    confirmedAt: booking.confirmedAt?.toISOString() ?? null,
    seatNumbers: booking.assignedSeats.map((seat: any) => seat.seatNumber),
    fromStageId: booking.fromStageId,
    toStageId: booking.toStageId,
    trip: {
      id: booking.trip.id,
      status: booking.trip.status,
      scheduledAt: booking.trip.scheduledAt.toISOString(),
      route: booking.trip.route,
      vehicle: booking.trip.vehicle
    },
    seatAssignments: booking.assignedSeats.map((seat: any) => ({
      seatNumber: seat.seatNumber,
      boardedAt: seat.boardedAt?.toISOString() ?? null,
      boardingStageId: seat.boardingStageId
    })),
    boardingPass: booking.boardingPass
      ? {
          status: booking.boardingPass.status,
          issuedAt: booking.boardingPass.issuedAt.toISOString(),
          usedAt: booking.boardingPass.usedAt?.toISOString() ?? null,
          usedByUserId: booking.boardingPass.usedByUserId,
          token: passToken(booking.boardingPass)
        }
      : null,
    refunds: booking.refunds.map(toRefundSummary),
    rating: booking.rating ? { stars: booking.rating.stars, createdAt: booking.rating.createdAt.toISOString() } : null
  };
}
