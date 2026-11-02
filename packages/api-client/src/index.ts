import type { ApiEnvelope, BookingSummary, CapacitySummary, FareQuote, FinancialLedgerEntry, FinancialLedgerSummary, FleetRadarItem, IncidentReportSummary, LocationFreshness, PassengerTripSummary, PaymentSummary, PayoutRequestResponse, PayoutSummary, PublicTripTrackingItem, RouteSummary, SaccoOperationsSummary, SaccoSummary, TripLocation, TripManifest, TripSummary, UserSummary, VehicleClass, VehicleSummary } from "@matatu/shared-types";

export class ApiClientError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "ApiClientError";
  }
}

export interface ApiClientOptions { baseUrl: string; fetcher?: typeof fetch; token?: string; }

export class MatatuApiClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private token: string | undefined;

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetcher = options.fetcher ?? fetch.bind(globalThis);
    this.token = options.token;
  }

  setToken(token: string | undefined) { this.token = token; }

  health() { return this.request<{ status: string; service: string; timestamp: string }>("/api/v1/health/live"); }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    const response = await this.fetcher(`${this.baseUrl}${path}`, { ...init, headers });
    const body = await response.json().catch(() => ({})) as ApiEnvelope<T> & { error?: { code?: string; message?: string } };
    if (!response.ok) throw new ApiClientError(response.status, body.error?.code ?? "HTTP_ERROR", body.error?.message ?? "Request failed");
    return body.data;
  }

  login(phone: string, password: string) { return this.request<{ accessToken: string; expiresAt: string; user: UserSummary }>("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ phone, password }) }); }
  me() { return this.request<UserSummary & { memberships: Array<{ saccoId: string; status: string }> }>("/api/v1/auth/me"); }
  sacco(saccoId: string) { return this.request<SaccoSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}`); }
  saccoSummary(saccoId: string) { return this.request<SaccoOperationsSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/summary`); }
  vehicles(saccoId: string) { return this.request<VehicleSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles`); }
  createVehicle(saccoId: string, input: { fleetNumber: string; plateNumber: string; capacity: number; vehicleClass?: VehicleClass; modelName?: string }) { return this.request<VehicleSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles`, { method: "POST", body: JSON.stringify(input) }); }
  routes(saccoId: string) { return this.request<RouteSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes`); }
  createRoute(saccoId: string, input: { name: string; origin: string; destination: string }) { return this.request<RouteSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes`, { method: "POST", body: JSON.stringify(input) }); }
  addRouteStage(saccoId: string, routeId: string, input: { name: string; sequence: number }) { return this.request<{ id: string; routeId: string; name: string; sequence: number }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes/${encodeURIComponent(routeId)}/stages`, { method: "POST", body: JSON.stringify(input) }); }
  createFare(saccoId: string, routeId: string, input: { fromStageId: string; toStageId: string; amountMinor: number; currency: string; daysOfWeek: number[] }) { return this.request<{ id: string; routeId: string; fromStageId: string; toStageId: string; amountMinor: number; currency: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes/${encodeURIComponent(routeId)}/fares`, { method: "POST", body: JSON.stringify(input) }); }
  trips(saccoId: string) { return this.request<TripSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips`); }
  createTrip(saccoId: string, input: { routeId: string; vehicleId: string; driverId: string; scheduledAt: string }) { return this.request<TripSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips`, { method: "POST", body: JSON.stringify(input) }); }
  discoveryRoutes(saccoId: string, from?: string, to?: string) { const query = new URLSearchParams(); if (from) query.set("from", from); if (to) query.set("to", to); return this.request<RouteSummary[]>(`/api/v1/discovery/saccos/${encodeURIComponent(saccoId)}/routes?${query}`); }
  discoveryTrips(saccoId: string, from?: string, to?: string) { const query = new URLSearchParams(); if (from) query.set("from", from); if (to) query.set("to", to); return this.request<PassengerTripSummary[]>(`/api/v1/discovery/saccos/${encodeURIComponent(saccoId)}/trips?${query}`); }
  discoveryActiveTracking(saccoId: string) { return this.request<PublicTripTrackingItem[]>(`/api/v1/discovery/saccos/${encodeURIComponent(saccoId)}/tracking/active`); }
  updateTripStatus(saccoId: string, tripId: string, status: "BOARDING" | "IN_TRANSIT" | "COMPLETED" | "CANCELLED") { return this.request<TripSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/status`, { method: "PATCH", body: JSON.stringify({ status }) }); }
  reportLocation(saccoId: string, tripId: string, input: { clientEventId: string; latitude: number; longitude: number; accuracyM?: number; recordedAt?: string }) { return this.request<{ id: string; tripId: string; latitude: number; longitude: number; recordedAt: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/location`, { method: "POST", body: JSON.stringify(input) }); }
  reportLocationBatch(saccoId: string, tripId: string, locations: Array<{ clientEventId: string; latitude: number; longitude: number; accuracyM?: number; recordedAt?: string }>) { return this.request<{ tripId: string; submittedCount: number; insertedCount: number; latestLocation: TripLocation | null }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/location/batch`, { method: "POST", body: JSON.stringify({ locations }) }); }
  fareQuote(saccoId: string, routeId: string, fromStageId: string, toStageId: string) { return this.request<FareQuote>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes/${encodeURIComponent(routeId)}/fares/quote?fromStageId=${encodeURIComponent(fromStageId)}&toStageId=${encodeURIComponent(toStageId)}`); }
  tripCapacity(saccoId: string, tripId: string, options?: { fromStageId?: string | undefined; toStageId?: string | undefined }) {
    const query = new URLSearchParams();
    if (options?.fromStageId) query.set("fromStageId", options.fromStageId);
    if (options?.toStageId) query.set("toStageId", options.toStageId);
    const qs = query.toString() ? `?${query.toString()}` : "";
    return this.request<CapacitySummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/capacity${qs}`);
  }
  latestLocation(saccoId: string, tripId: string) { return this.request<LocationFreshness>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/location/latest`); }
  createBooking(saccoId: string, tripId: string, input: { seats: number; idempotencyKey: string; fromStageId: string; toStageId: string }) { return this.request<BookingSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings`, { method: "POST", body: JSON.stringify(input) }); }
  createWalkInBooking(saccoId: string, tripId: string, input: { seats: number; idempotencyKey: string; fromStageId: string; toStageId: string; passengerPhone?: string; passengerName?: string; cashCollectedMinor?: number }) { return this.request<BookingSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/walk-in`, { method: "POST", body: JSON.stringify(input) }); }
  tripManifest(saccoId: string, tripId: string) { return this.request<TripManifest>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/manifest`); }
  fleetRadar(saccoId: string) { return this.request<FleetRadarItem[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/tracking/fleet/radar`); }
  financialLedger(saccoId: string) { return this.request<{ summary: FinancialLedgerSummary; entries: FinancialLedgerEntry[] }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/ledger`); }
  disbursePayout(saccoId: string, input: { phone: string; amountMinor: number; remarks: string; accountType: "VEHICLE_OWNER_PAYOUT" | "DRIVER_DAILY_ALLOWANCE"; idempotencyKey: string }) { return this.request<PayoutRequestResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/disburse`, { method: "POST", body: JSON.stringify(input) }); }
  payouts(saccoId: string) { return this.request<PayoutSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/payouts`); }
  reconcilePayout(saccoId: string, payoutId: string, input: { resolution: "PAID" | "FAILED"; note: string }) { return this.request<PayoutSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/payouts/${encodeURIComponent(payoutId)}/reconcile`, { method: "PATCH", body: JSON.stringify(input) }); }
  incidents(saccoId: string) { return this.request<IncidentReportSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/incidents`); }
  reportIncident(saccoId: string, input: { tripId?: string; vehicleId?: string; category: string; severity?: string; description: string; latitude?: number; longitude?: number }) { return this.request<IncidentReportSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/incidents`, { method: "POST", body: JSON.stringify(input) }); }
  resolveIncident(saccoId: string, incidentId: string, input: { status: "INVESTIGATING" | "RESOLVED" | "DISMISSED"; resolution: string }) { return this.request<IncidentReportSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/incidents/${encodeURIComponent(incidentId)}/resolve`, { method: "PATCH", body: JSON.stringify(input) }); }
  initiateMpesa(saccoId: string, tripId: string, bookingId: string, phone: string, idempotencyKey: string) { return this.request<PaymentSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}/payments/stk`, { method: "POST", body: JSON.stringify({ phone, idempotencyKey }) }); }
}
