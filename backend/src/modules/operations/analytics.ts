import type {
  BookingSource,
  BookingStatus,
  DailyOperationsRow,
  IncidentSeverity,
  IncidentStatus,
  OperationsAlert,
  OperationsAnalytics,
  OperationsExportDataset,
  OperationsKpiSummary,
  OperationsRange,
  RoutePerformanceRow,
  TripStatus
} from "@matatu/shared-types";

export interface AnalyticsTripRecord {
  id: string;
  status: TripStatus;
  routeId: string;
  routeName: string;
  scheduledAt: Date;
  startedAt: Date | null;
  vehicleCapacity: number;
  bookings: Array<{ seats: number; status: BookingStatus; source: BookingSource; passengerId: string }>;
}

export interface AnalyticsPaymentRecord {
  tripId: string;
  amountMinor: number;
  currency: string;
  provider: string;
}

export interface AnalyticsIncidentRecord {
  status: IncidentStatus;
  severity: IncidentSeverity;
}

export interface AnalyticsInput {
  range: OperationsRange;
  trips: AnalyticsTripRecord[];
  payments: AnalyticsPaymentRecord[];
  incidents: AnalyticsIncidentRecord[];
  now?: Date;
}

export const MAX_ANALYTICS_DAYS = 90;
export const ON_TIME_START_GRACE_MINUTES = 15;

const nairobiDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" });

export function nairobiDateKey(value: Date) {
  const parts = nairobiDay.formatToParts(value);
  const year = parts.find((part) => part.type === "year")?.value ?? "0000";
  const month = parts.find((part) => part.type === "month")?.value ?? "00";
  const day = parts.find((part) => part.type === "day")?.value ?? "00";
  return `${year}-${month}-${day}`;
}

export function percentage(part: number, total: number) {
  if (total <= 0) return null;
  return Math.round((part / total) * 1000) / 10;
}

function singleCurrency(currencies: Set<string>) {
  return currencies.size === 1 ? [...currencies][0] ?? null : null;
}

function startOfNairobiDay(date: Date) {
  const key = nairobiDateKey(date);
  return new Date(`${key}T00:00:00+03:00`);
}

export function resolveAnalyticsRange(from?: string, to?: string, now = new Date()): { from: Date; to: Date; range: OperationsRange } {
  const todayStart = startOfNairobiDay(now);
  const defaultFrom = new Date(todayStart.getTime() - 6 * 24 * 60 * 60 * 1000);
  const parseBoundary = (value: string | undefined, fallback: Date) => {
    if (!value) return fallback;
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return new Date(`${trimmed}T00:00:00+03:00`);
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };
  const fromDate = parseBoundary(from, defaultFrom);
  const toDate = parseBoundary(to, now);
  if (!fromDate || !toDate) throw new Error("Analytics range must contain valid dates");
  if (toDate.getTime() <= fromDate.getTime()) throw new Error("Analytics range end must be after its start");
  const days = Math.ceil((toDate.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000));
  if (days > MAX_ANALYTICS_DAYS) throw new Error(`Analytics range cannot exceed ${MAX_ANALYTICS_DAYS} days`);
  return {
    from: fromDate,
    to: toDate,
    range: { from: fromDate.toISOString(), to: toDate.toISOString(), timeZone: "Africa/Nairobi", days }
  };
}

function emptySummary(): OperationsKpiSummary {
  return {
    trips: { total: 0, scheduled: 0, active: 0, completed: 0, cancelled: 0 },
    onTimeStarts: { measured: 0, onTime: 0, percentage: null },
    bookings: { confirmed: 0, held: 0, cancelled: 0, expired: 0, seatsSold: 0, onlineSeats: 0, walkInSeats: 0 },
    revenue: { verifiedMinor: 0, cashMinor: 0, mpesaMinor: 0, currency: null },
    occupancy: { seatsOffered: 0, seatsSold: 0, percentage: null },
    passengers: { unique: 0 },
    incidents: { open: 0, critical: 0 }
  };
}

interface RouteAccumulator {
  row: RoutePerformanceRow;
  seatsOffered: number;
  measured: number;
  onTime: number;
  totalDelay: number;
  currencies: Set<string>;
}

export function aggregateOperationsAnalytics(input: AnalyticsInput): OperationsAnalytics {
  const now = input.now ?? new Date();
  const summary = emptySummary();
  const passengers = new Set<string>();
  const revenueCurrencies = new Set<string>();
  const routes = new Map<string, RouteAccumulator>();
  const dailyRows = new Map<string, DailyOperationsRow>();
  const dailyCurrencies = new Map<string, Set<string>>();
  const tripRoute = new Map<string, string>();
  const tripDay = new Map<string, string>();

  for (const trip of input.trips) {
    tripRoute.set(trip.id, trip.routeId);
    const day = nairobiDateKey(trip.scheduledAt);
    tripDay.set(trip.id, day);

    summary.trips.total += 1;
    if (trip.status === "SCHEDULED") summary.trips.scheduled += 1;
    if (trip.status === "BOARDING" || trip.status === "IN_TRANSIT") summary.trips.active += 1;
    if (trip.status === "COMPLETED") summary.trips.completed += 1;
    if (trip.status === "CANCELLED") summary.trips.cancelled += 1;

    let route = routes.get(trip.routeId);
    if (!route) {
      route = {
        row: {
          routeId: trip.routeId,
          routeName: trip.routeName,
          trips: 0,
          completed: 0,
          seatsSold: 0,
          revenueMinor: 0,
          currency: null,
          occupancyPercentage: null,
          onTimePercentage: null,
          averageStartDelayMinutes: null
        },
        seatsOffered: 0,
        measured: 0,
        onTime: 0,
        totalDelay: 0,
        currencies: new Set()
      };
      routes.set(trip.routeId, route);
    }
    route.row.trips += 1;
    if (trip.status === "COMPLETED") route.row.completed += 1;

    if (["COMPLETED", "IN_TRANSIT", "BOARDING"].includes(trip.status)) {
      summary.occupancy.seatsOffered += trip.vehicleCapacity;
      route.seatsOffered += trip.vehicleCapacity;
    }

    if (trip.startedAt) {
      const delayMinutes = Math.round((trip.startedAt.getTime() - trip.scheduledAt.getTime()) / 60_000);
      summary.onTimeStarts.measured += 1;
      route.measured += 1;
      route.totalDelay += delayMinutes;
      if (delayMinutes <= ON_TIME_START_GRACE_MINUTES) {
        summary.onTimeStarts.onTime += 1;
        route.onTime += 1;
      }
    }

    let daily = dailyRows.get(day);
    if (!daily) {
      daily = { date: day, trips: 0, completed: 0, seatsSold: 0, revenueMinor: 0, currency: null };
      dailyRows.set(day, daily);
    }
    daily.trips += 1;
    if (trip.status === "COMPLETED") daily.completed += 1;

    for (const booking of trip.bookings) {
      if (booking.status === "CONFIRMED") {
        summary.bookings.confirmed += 1;
        summary.bookings.seatsSold += booking.seats;
        route.row.seatsSold += booking.seats;
        daily.seatsSold += booking.seats;
        if (booking.source === "ONLINE_APP") summary.bookings.onlineSeats += booking.seats;
        else summary.bookings.walkInSeats += booking.seats;
        passengers.add(booking.passengerId);
      } else if (booking.status === "HELD") summary.bookings.held += 1;
      else if (booking.status === "CANCELLED") summary.bookings.cancelled += 1;
      else if (booking.status === "EXPIRED") summary.bookings.expired += 1;
    }
  }

  for (const payment of input.payments) {
    summary.revenue.verifiedMinor += payment.amountMinor;
    if (payment.provider === "CASH") summary.revenue.cashMinor += payment.amountMinor;
    else summary.revenue.mpesaMinor += payment.amountMinor;
    revenueCurrencies.add(payment.currency);

    const routeId = tripRoute.get(payment.tripId);
    if (routeId) {
      const route = routes.get(routeId);
      if (route) {
        route.row.revenueMinor += payment.amountMinor;
        route.currencies.add(payment.currency);
      }
    }
    const day = tripDay.get(payment.tripId);
    if (day) {
      const daily = dailyRows.get(day);
      if (daily) daily.revenueMinor += payment.amountMinor;
      const currencies = dailyCurrencies.get(day) ?? new Set<string>();
      currencies.add(payment.currency);
      dailyCurrencies.set(day, currencies);
    }
  }

  summary.revenue.currency = singleCurrency(revenueCurrencies);
  summary.occupancy.seatsSold = summary.bookings.seatsSold;
  summary.occupancy.percentage = percentage(summary.occupancy.seatsSold, summary.occupancy.seatsOffered);
  summary.onTimeStarts.percentage = percentage(summary.onTimeStarts.onTime, summary.onTimeStarts.measured);
  summary.passengers.unique = passengers.size;

  for (const incident of input.incidents) {
    if (incident.status === "REPORTED" || incident.status === "INVESTIGATING") {
      summary.incidents.open += 1;
      if (incident.severity === "CRITICAL") summary.incidents.critical += 1;
    }
  }

  const byRoute: RoutePerformanceRow[] = [...routes.values()].map((route) => ({
    ...route.row,
    currency: singleCurrency(route.currencies),
    occupancyPercentage: percentage(route.row.seatsSold, route.seatsOffered),
    onTimePercentage: percentage(route.onTime, route.measured),
    averageStartDelayMinutes: route.measured > 0 ? Math.round((route.totalDelay / route.measured) * 10) / 10 : null
  }));
  byRoute.sort((first, second) => second.revenueMinor - first.revenueMinor || second.trips - first.trips || first.routeName.localeCompare(second.routeName));

  const daily: DailyOperationsRow[] = [...dailyRows.values()]
    .map((row) => ({ ...row, currency: singleCurrency(dailyCurrencies.get(row.date) ?? new Set<string>()) ?? summary.revenue.currency }))
    .sort((first, second) => first.date.localeCompare(second.date));

  return {
    range: input.range,
    generatedAt: now.toISOString(),
    summary,
    byRoute,
    daily
  };
}

export function escapeCsvValue(value: string | number | null | undefined) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>) {
  const lines = [headers.map(escapeCsvValue).join(",")];
  for (const row of rows) lines.push(row.map(escapeCsvValue).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

export function analyticsToCsv(analytics: OperationsAnalytics, dataset: Exclude<OperationsExportDataset, "alerts">) {
  if (dataset === "summary") {
    const summary = analytics.summary;
    return toCsv(["Metric", "Value"], [
      ["Range start", analytics.range.from],
      ["Range end", analytics.range.to],
      ["Trips scheduled", summary.trips.total],
      ["Trips completed", summary.trips.completed],
      ["Trips active", summary.trips.active],
      ["Trips cancelled", summary.trips.cancelled],
      ["On-time starts measured", summary.onTimeStarts.measured],
      ["On-time starts", summary.onTimeStarts.onTime],
      ["On-time percentage", summary.onTimeStarts.percentage],
      ["Confirmed bookings", summary.bookings.confirmed],
      ["Seats sold", summary.bookings.seatsSold],
      ["Online seats", summary.bookings.onlineSeats],
      ["Walk-in seats", summary.bookings.walkInSeats],
      ["Unique passengers", summary.passengers.unique],
      ["Verified revenue (minor units)", summary.revenue.verifiedMinor],
      ["Cash revenue (minor units)", summary.revenue.cashMinor],
      ["M-Pesa revenue (minor units)", summary.revenue.mpesaMinor],
      ["Currency", summary.revenue.currency ?? (summary.revenue.verifiedMinor > 0 ? "MIXED" : "")],
      ["Occupancy percentage", summary.occupancy.percentage],
      ["Open incidents", summary.incidents.open]
    ]);
  }
  if (dataset === "routes") {
    return toCsv(
      ["Route ID", "Route", "Trips", "Completed", "Seats sold", "Occupancy %", "On-time %", "Average start delay (minutes)", "Revenue (minor units)", "Currency"],
      analytics.byRoute.map((row) => [row.routeId, row.routeName, row.trips, row.completed, row.seatsSold, row.occupancyPercentage, row.onTimePercentage, row.averageStartDelayMinutes, row.revenueMinor, row.currency ?? (row.revenueMinor > 0 ? "MIXED" : "")])
    );
  }
  return toCsv(
    ["Date", "Trips", "Completed", "Seats sold", "Revenue (minor units)", "Currency"],
    analytics.daily.map((row) => [row.date, row.trips, row.completed, row.seatsSold, row.revenueMinor, row.currency ?? (row.revenueMinor > 0 ? "MIXED" : "")])
  );
}

export function alertsToCsv(alerts: OperationsAlert[]) {
  return toCsv(
    ["Severity", "Code", "Title", "Detail", "Entity", "Entity ID", "Trip ID", "Created at"],
    alerts.map((alert) => [alert.severity, alert.code, alert.title, alert.detail, alert.entityType, alert.entityId, alert.tripId, alert.createdAt])
  );
}
