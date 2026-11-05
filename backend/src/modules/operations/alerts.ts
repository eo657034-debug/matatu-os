import type {
  IncidentSeverity,
  IncidentStatus,
  OperationsAlert,
  OperationsAlertSeverity,
  OperationsAlertsResponse,
  PayoutStatus,
  TripStatus
} from "@matatu/shared-types";

export interface AlertTripSnapshot {
  id: string;
  status: TripStatus;
  scheduledAt: Date;
  startedAt: Date | null;
  routeName: string | null;
  vehicleLabel: string | null;
  latestLocationAt: Date | null;
}

export interface AlertIncidentSnapshot {
  id: string;
  category: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  description: string;
  createdAt: Date;
}

export interface AlertPayoutSnapshot {
  id: string;
  status: PayoutStatus;
  amountMinor: number;
  currency: string;
  phone: string;
  requestedAt: Date;
}

export interface AlertPaymentEventSnapshot {
  id: string;
  provider: string;
  providerEventId: string;
  eventType: string;
  receivedAt: Date;
}

export interface AlertRouteSnapshot {
  id: string;
  name: string;
  activeFareCount: number;
}

export interface AlertVehicleSnapshot {
  id: string;
  fleetNumber: string;
  plateNumber: string;
  driverAssignmentCount: number;
}

export interface AlertSnapshot {
  trips: AlertTripSnapshot[];
  incidents: AlertIncidentSnapshot[];
  payouts: AlertPayoutSnapshot[];
  unmatchedPaymentEvents: AlertPaymentEventSnapshot[];
  routes: AlertRouteSnapshot[];
  vehicles: AlertVehicleSnapshot[];
  now?: Date;
}

const STALE_WARNING_SECONDS = 180;
const STALE_CRITICAL_SECONDS = 600;
const START_GRACE_MINUTES = 15;
const LONG_TRIP_HOURS = 5;
const UNMATCHED_EVENT_HOURS = 24;

const severityRank: Record<OperationsAlertSeverity, number> = { CRITICAL: 0, WARNING: 1, INFO: 2 };

function minutesBetween(from: Date, to: Date) {
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));
}

function money(amountMinor: number, currency: string) {
  return `${currency} ${(amountMinor / 100).toFixed(2)}`;
}

function incidentSeverity(severity: IncidentSeverity): OperationsAlertSeverity {
  if (severity === "CRITICAL") return "CRITICAL";
  if (severity === "HIGH") return "WARNING";
  return "INFO";
}

export function deriveOperationsAlerts(snapshot: AlertSnapshot): OperationsAlertsResponse {
  const now = snapshot.now ?? new Date();
  const alerts: OperationsAlert[] = [];

  for (const trip of snapshot.trips) {
    const vehicle = trip.vehicleLabel ?? "Unassigned vehicle";
    const route = trip.routeName ?? "Unknown route";

    if (trip.status === "IN_TRANSIT") {
      if (!trip.latestLocationAt) {
        alerts.push({
          id: `stale-gps-${trip.id}`,
          code: "STALE_GPS",
          severity: "CRITICAL",
          title: "In-transit trip has no GPS report",
          detail: `${vehicle} on ${route} is in transit but has not reported a location. Dispatch cannot verify its position.`,
          entityType: "TRIP",
          entityId: trip.id,
          tripId: trip.id,
          createdAt: (trip.startedAt ?? trip.scheduledAt).toISOString(),
          actionLabel: "Open radar",
          actionTarget: "radar"
        });
      } else {
        const staleSeconds = Math.max(0, Math.round((now.getTime() - trip.latestLocationAt.getTime()) / 1000));
        if (staleSeconds > STALE_WARNING_SECONDS) {
          const severity: OperationsAlertSeverity = staleSeconds > STALE_CRITICAL_SECONDS ? "CRITICAL" : "WARNING";
          const minutes = Math.max(1, Math.round(staleSeconds / 60));
          alerts.push({
            id: `stale-gps-${trip.id}`,
            code: "STALE_GPS",
            severity,
            title: "Fleet GPS report is stale",
            detail: `${vehicle} on ${route} last reported ${minutes} minute${minutes === 1 ? "" : "s"} ago. Positions on the map are older than the freshness window.`,
            entityType: "TRIP",
            entityId: trip.id,
            tripId: trip.id,
            createdAt: trip.latestLocationAt.toISOString(),
            actionLabel: "Open radar",
            actionTarget: "radar"
          });
        }
      }
    }

    if (trip.status === "SCHEDULED") {
      const lateMinutes = minutesBetween(trip.scheduledAt, now);
      if (lateMinutes > START_GRACE_MINUTES) {
        alerts.push({
          id: `late-start-${trip.id}`,
          code: "TRIP_NOT_STARTED",
          severity: "WARNING",
          title: "Scheduled trip has not started",
          detail: `${vehicle} on ${route} was scheduled ${lateMinutes} minutes ago and is still not boarding or in transit.`,
          entityType: "TRIP",
          entityId: trip.id,
          tripId: trip.id,
          createdAt: trip.scheduledAt.toISOString(),
          actionLabel: "Review schedule",
          actionTarget: "trips"
        });
      }
    }

    if (trip.status === "IN_TRANSIT" && trip.startedAt) {
      const runningHours = (now.getTime() - trip.startedAt.getTime()) / 3_600_000;
      if (runningHours > LONG_TRIP_HOURS) {
        alerts.push({
          id: `long-running-${trip.id}`,
          code: "TRIP_LONG_RUNNING",
          severity: "WARNING",
          title: "Trip has been running for a long time",
          detail: `${vehicle} on ${route} has been in transit for ${Math.round(runningHours)} hours without completion.`,
          entityType: "TRIP",
          entityId: trip.id,
          tripId: trip.id,
          createdAt: trip.startedAt.toISOString(),
          actionLabel: "Review trip",
          actionTarget: "trips"
        });
      }
    }
  }

  for (const incident of snapshot.incidents) {
    if (!["REPORTED", "INVESTIGATING"].includes(incident.status)) continue;
    alerts.push({
      id: `incident-${incident.id}`,
      code: "UNRESOLVED_INCIDENT",
      severity: incidentSeverity(incident.severity),
      title: `${incident.severity.toLowerCase()} ${incident.category.replace(/_/g, " ").toLowerCase()} incident`,
      detail: incident.description,
      entityType: "INCIDENT",
      entityId: incident.id,
      tripId: null,
      createdAt: incident.createdAt.toISOString(),
      actionLabel: "Open incidents",
      actionTarget: "incidents"
    });
  }

  for (const payout of snapshot.payouts) {
    if (payout.status !== "RECONCILIATION_REQUIRED") continue;
    alerts.push({
      id: `payout-${payout.id}`,
      code: "PAYOUT_RECONCILIATION",
      severity: "CRITICAL",
      title: "Payout needs reconciliation",
      detail: `${money(payout.amountMinor, payout.currency)} to ${payout.phone} has an unknown provider outcome. Confirm it against the M-Pesa statement before retrying.`,
      entityType: "PAYOUT",
      entityId: payout.id,
      tripId: null,
      createdAt: payout.requestedAt.toISOString(),
      actionLabel: "Open finance",
      actionTarget: "finance"
    });
  }

  const unmatchedCutoff = now.getTime() - UNMATCHED_EVENT_HOURS * 3_600_000;
  for (const event of snapshot.unmatchedPaymentEvents) {
    if (event.receivedAt.getTime() < unmatchedCutoff) continue;
    alerts.push({
      id: `payment-event-${event.id}`,
      code: "UNMATCHED_PAYMENT",
      severity: "WARNING",
      title: "Provider payment is not linked to a booking",
      detail: `${event.provider} ${event.eventType} (${event.providerEventId}) could not be matched to a booking. An operator must review it.`,
      entityType: "PAYMENT",
      entityId: event.id,
      tripId: null,
      createdAt: event.receivedAt.toISOString(),
      actionLabel: "Open finance",
      actionTarget: "finance"
    });
  }

  for (const route of snapshot.routes) {
    if (route.activeFareCount > 0) continue;
    alerts.push({
      id: `route-fare-${route.id}`,
      code: "ROUTE_WITHOUT_FARE",
      severity: "INFO",
      title: "Route has no active fare",
      detail: `${route.name} is active but has no active fare rule. Passengers cannot be quoted on this route.`,
      entityType: "ROUTE",
      entityId: route.id,
      tripId: null,
      createdAt: now.toISOString(),
      actionLabel: "Open routes",
      actionTarget: "routes"
    });
  }

  for (const vehicle of snapshot.vehicles) {
    if (vehicle.driverAssignmentCount > 0) continue;
    alerts.push({
      id: `vehicle-driver-${vehicle.id}`,
      code: "VEHICLE_WITHOUT_DRIVER",
      severity: "INFO",
      title: "Vehicle has no assigned driver",
      detail: `${vehicle.fleetNumber} (${vehicle.plateNumber}) cannot be scheduled until a driver is assigned.`,
      entityType: "VEHICLE",
      entityId: vehicle.id,
      tripId: null,
      createdAt: now.toISOString(),
      actionLabel: "Open fleet",
      actionTarget: "fleet"
    });
  }

  alerts.sort((first, second) => {
    const severityDifference = severityRank[first.severity] - severityRank[second.severity];
    if (severityDifference !== 0) return severityDifference;
    return first.createdAt.localeCompare(second.createdAt);
  });

  return {
    generatedAt: now.toISOString(),
    counts: {
      critical: alerts.filter((alert) => alert.severity === "CRITICAL").length,
      warning: alerts.filter((alert) => alert.severity === "WARNING").length,
      info: alerts.filter((alert) => alert.severity === "INFO").length,
      total: alerts.length
    },
    alerts
  };
}
