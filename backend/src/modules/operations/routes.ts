import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { requireSaccoFeature } from "../auth/entitlements.js";
import { deriveOperationsAlerts } from "./alerts.js";
import { aggregateOperationsAnalytics, alertsToCsv, analyticsToCsv, resolveAnalyticsRange } from "./analytics.js";
import type { OperationsRange } from "@matatu/shared-types";

const dateBoundary = z.string().trim().min(1).max(40).optional();
const analyticsQuerySchema = z.object({ from: dateBoundary, to: dateBoundary });
const exportQuerySchema = z.object({
  dataset: z.enum(["summary", "routes", "daily", "alerts"]).default("summary"),
  from: dateBoundary,
  to: dateBoundary
});
const refundQueueSchema = z.object({
  status: z.enum(["REQUESTED", "APPROVED", "REJECTED", "PAID"]).optional()
});

export const operationsRouter: Router = Router({ mergeParams: true });

async function loadAlerts(saccoId: string) {
  const [trips, incidents, payouts, routes, vehicles] = await Promise.all([
    prisma.trip.findMany({
      where: { saccoId, status: { in: ["SCHEDULED", "BOARDING", "IN_TRANSIT"] } },
      select: {
        id: true,
        status: true,
        scheduledAt: true,
        startedAt: true,
        route: { select: { name: true } },
        vehicle: { select: { fleetNumber: true, plateNumber: true } },
        locations: { select: { recordedAt: true }, orderBy: { recordedAt: "desc" }, take: 1 }
      },
      orderBy: { scheduledAt: "asc" }
    }),
    prisma.incidentReport.findMany({
      where: { saccoId, status: { in: ["REPORTED", "INVESTIGATING"] } },
      select: { id: true, category: true, severity: true, status: true, description: true, createdAt: true }
    }),
    prisma.payout.findMany({
      where: { saccoId, status: "RECONCILIATION_REQUIRED" },
      select: { id: true, status: true, amountMinor: true, currency: true, phone: true, requestedAt: true }
    }),
    prisma.route.findMany({
      where: { saccoId, active: true },
      select: { id: true, name: true, fareRules: { where: { active: true }, select: { id: true }, take: 1 } }
    }),
    prisma.vehicle.findMany({
      where: { saccoId, active: true },
      select: { id: true, fleetNumber: true, plateNumber: true, assignments: { select: { driverId: true }, take: 1 } }
    })
  ]);

  return deriveOperationsAlerts({
    trips: trips.map((trip) => ({
      id: trip.id,
      status: trip.status,
      scheduledAt: trip.scheduledAt,
      startedAt: trip.startedAt,
      routeName: trip.route.name,
      vehicleLabel: `${trip.vehicle.fleetNumber} (${trip.vehicle.plateNumber})`,
      latestLocationAt: trip.locations[0]?.recordedAt ?? null
    })),
    incidents,
    payouts,
    unmatchedPaymentEvents: [],
    routes: routes.map((route) => ({ id: route.id, name: route.name, activeFareCount: route.fareRules.length })),
    vehicles: vehicles.map((vehicle) => ({
      id: vehicle.id,
      fleetNumber: vehicle.fleetNumber,
      plateNumber: vehicle.plateNumber,
      driverAssignmentCount: vehicle.assignments.length
    }))
  });
}

async function loadAnalytics(saccoId: string, range: OperationsRange) {
  const from = new Date(range.from);
  const to = new Date(range.to);
  const [trips, payments, incidents] = await Promise.all([
    prisma.trip.findMany({
      where: { saccoId, scheduledAt: { gte: from, lte: to } },
      select: {
        id: true,
        status: true,
        scheduledAt: true,
        startedAt: true,
        route: { select: { id: true, name: true } },
        vehicle: { select: { capacity: true } },
        bookings: { select: { seats: true, status: true, source: true, passengerId: true } }
      },
      orderBy: { scheduledAt: "asc" }
    }),
    prisma.payment.findMany({
      where: { status: "VERIFIED", booking: { trip: { saccoId, scheduledAt: { gte: from, lte: to } } } },
      select: { amountMinor: true, currency: true, provider: true, booking: { select: { tripId: true } } }
    }),
    prisma.incidentReport.findMany({
      where: { saccoId, createdAt: { gte: from, lte: to } },
      select: { status: true, severity: true }
    })
  ]);

  return aggregateOperationsAnalytics({
    range,
    trips: trips.map((trip) => ({
      id: trip.id,
      status: trip.status,
      routeId: trip.route.id,
      routeName: trip.route.name,
      scheduledAt: trip.scheduledAt,
      startedAt: trip.startedAt,
      vehicleCapacity: trip.vehicle.capacity,
      bookings: trip.bookings
    })),
    payments: payments.map((payment) => ({
      tripId: payment.booking.tripId,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      provider: payment.provider
    })),
    incidents
  });
}

operationsRouter.get("/alerts", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: await loadAlerts(saccoId) });
  } catch (error) {
    next(error);
  }
});

operationsRouter.get("/notifications", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [incidents, failedPayments, alerts, newDrivers, newPassengers] = await Promise.all([
      prisma.incidentReport.findMany({
        where: { saccoId, createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, category: true, severity: true, status: true, description: true, createdAt: true }
      }),
      prisma.payment.findMany({
        where: { status: "FAILED", booking: { trip: { saccoId } }, createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, providerRef: true, phone: true, amountMinor: true, currency: true, createdAt: true, booking: { select: { reference: true } } }
      }),
      loadAlerts(saccoId),
      prisma.user.count({ where: { role: { in: ["DRIVER", "RELIEF_DRIVER"] }, createdAt: { gte: since }, memberships: { some: { saccoId } } } }),
      prisma.user.count({ where: { role: "PASSENGER", createdAt: { gte: since }, bookings: { some: { trip: { saccoId } } } } })
    ]);

    type Note = { id: string; kind: string; severity: "INFO" | "SUCCESS" | "WARNING" | "CRITICAL"; title: string; detail: string; createdAt: string; actionTarget: string | null; actionLabel: string | null };
    const items: Note[] = [];

    if (newDrivers > 0) items.push({ id: `drivers-${saccoId}`, kind: "DRIVER_REGISTERED", severity: "INFO", title: `${newDrivers} new driver${newDrivers === 1 ? "" : "s"} registered`, detail: "Review and assign vehicles and routes.", createdAt: since.toISOString(), actionTarget: "drivers", actionLabel: "Review drivers" });
    if (newPassengers > 0) items.push({ id: `passengers-${saccoId}`, kind: "PASSENGER_REGISTERED", severity: "INFO", title: `${newPassengers} new passenger${newPassengers === 1 ? "" : "s"} joined`, detail: "Passengers have booked their first trips on your routes.", createdAt: since.toISOString(), actionTarget: "passengers", actionLabel: "View passengers" });

    for (const incident of incidents) {
      const resolved = incident.status === "RESOLVED" || incident.status === "DISMISSED";
      items.push({
        id: `incident-${incident.id}`,
        kind: resolved ? "INCIDENT_RESOLVED" : "INCIDENT_REPORTED",
        severity: resolved ? "SUCCESS" : incident.severity === "CRITICAL" || incident.severity === "HIGH" ? "CRITICAL" : "WARNING",
        title: resolved ? `Incident resolved · ${incident.category.replace(/_/g, " ")}` : `Incident reported · ${incident.category.replace(/_/g, " ")}`,
        detail: incident.description,
        createdAt: incident.createdAt.toISOString(),
        actionTarget: "incidents",
        actionLabel: "Open incidents"
      });
    }

    for (const payment of failedPayments) {
      items.push({
        id: `payment-${payment.id}`,
        kind: "PAYMENT_FAILED",
        severity: "WARNING",
        title: "M-Pesa payment failed",
        detail: `Booking ${payment.booking.reference} · ${payment.phone ?? "no phone"} · ${payment.currency} ${(payment.amountMinor / 100).toFixed(2)}`,
        createdAt: payment.createdAt.toISOString(),
        actionTarget: "payments",
        actionLabel: "Investigate"
      });
    }

    for (const alert of alerts.alerts) {
      const kindByCode: Record<string, string> = {
        STALE_GPS: "TRIP_STALE_GPS",
        TRIP_NOT_STARTED: "TRIP_NOT_STARTED",
        TRIP_LONG_RUNNING: "TRIP_LONG_RUNNING",
        UNRESOLVED_INCIDENT: "INCIDENT_REPORTED",
        PAYOUT_RECONCILIATION: "PAYOUT_RECONCILIATION",
        UNMATCHED_PAYMENT: "UNMATCHED_PAYMENT",
        ROUTE_WITHOUT_FARE: "ROUTE_WITHOUT_FARE",
        VEHICLE_WITHOUT_DRIVER: "VEHICLE_OFFLINE"
      };
      items.push({
        id: `alert-${alert.id}`,
        kind: kindByCode[alert.code] ?? "TRIP_STALE_GPS",
        severity: alert.severity === "CRITICAL" ? "CRITICAL" : alert.severity === "WARNING" ? "WARNING" : "INFO",
        title: alert.title,
        detail: alert.detail,
        createdAt: alert.createdAt,
        actionTarget: alert.actionTarget,
        actionLabel: alert.actionLabel
      });
    }

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const trimmed = items.slice(0, 50);

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), total: trimmed.length, items: trimmed } });
  } catch (error) {
    next(error);
  }
});

operationsRouter.get("/refunds", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const parsed = refundQueueSchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, "Refund query is invalid", "VALIDATION_ERROR", parsed.error.issues);
    const refunds = await prisma.refund.findMany({
      where: {
        trip: { saccoId },
        ...(parsed.data.status ? { status: parsed.data.status } : { status: { in: ["REQUESTED", "APPROVED", "PAID"] } })
      },
      orderBy: { requestedAt: "desc" },
      take: 100,
      select: {
        id: true,
        bookingId: true,
        tripId: true,
        amountMinor: true,
        currency: true,
        policy: true,
        reason: true,
        status: true,
        requestedAt: true,
        reviewedAt: true,
        paidAt: true,
        booking: { select: { reference: true, passenger: { select: { displayName: true } } } },
        trip: { select: { scheduledAt: true, route: { select: { name: true } } } }
      }
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      data: refunds.map((refund) => ({
        id: refund.id,
        bookingId: refund.bookingId,
        tripId: refund.tripId,
        bookingReference: refund.booking.reference,
        passengerName: refund.booking.passenger.displayName,
        routeName: refund.trip.route.name,
        departureAt: refund.trip.scheduledAt.toISOString(),
        amountMinor: refund.amountMinor,
        currency: refund.currency,
        policy: refund.policy,
        reason: refund.reason,
        status: refund.status,
        requestedAt: refund.requestedAt.toISOString(),
        reviewedAt: refund.reviewedAt?.toISOString() ?? null,
        paidAt: refund.paidAt?.toISOString() ?? null
      }))
    });
  } catch (error) {
    next(error);
  }
});

operationsRouter.get("/analytics", authenticate, requireSaccoMembership, requireSaccoFeature("analytics_exports"), requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const parsed = analyticsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, "Analytics query is invalid", "VALIDATION_ERROR", parsed.error.issues);
    let resolved;
    try {
      resolved = resolveAnalyticsRange(parsed.data.from, parsed.data.to);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Analytics range is invalid", "ANALYTICS_RANGE_INVALID");
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: await loadAnalytics(saccoId, resolved.range) });
  } catch (error) {
    next(error);
  }
});

operationsRouter.get("/analytics/export", authenticate, requireSaccoMembership, requireSaccoFeature("analytics_exports"), requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const parsed = exportQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, "Export query is invalid", "VALIDATION_ERROR", parsed.error.issues);
    const { dataset } = parsed.data;

    let csv: string;
    if (dataset === "alerts") {
      csv = alertsToCsv((await loadAlerts(saccoId)).alerts);
    } else {
      let range: OperationsRange;
      try {
        range = resolveAnalyticsRange(parsed.data.from, parsed.data.to).range;
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "Analytics range is invalid", "ANALYTICS_RANGE_INVALID");
      }
      csv = analyticsToCsv(await loadAnalytics(saccoId, range), dataset);
    }

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="matatu-${dataset}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(csv);
  } catch (error) {
    next(error);
  }
});
