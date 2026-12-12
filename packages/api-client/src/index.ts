import type { AccountErasureResult, AdminAccessActivationResult, AdminAccessRequestResult, AdminAccessRequestSummary, AdminAccessStatus, AdminPasswordResetLinkResult, ApiEnvelope, AssistantActionOutcome, AssistantHistory, AssistantReply, AssistantStatus, BoardingPassSummary, BoardingVerification, BookingDetail, BookingRefundSummary, BookingSummary, CapacitySummary, CreateSaccoResult, DriverListResponse, DriverRatingItem, FareQuote, FinancialLedgerEntry, FinancialLedgerSummary, FleetRadarItem, IncidentReportSummary, LocationFreshness, MfaChallengeResult, MfaEnrollment, MfaEnrollmentResult, MfaRecoveryCodesResult, MfaScope, MfaStatus, MpesaProbeResult, MpesaShortCodeType, NotificationsResponse, OperationsAlertsResponse, OperationsAnalytics, OperationsExportDataset, PassengerDataExport, PassengerListResponse, PassengerTripSummary, PaymentSummary, PaymentsReadiness, PaymentTransactionsResponse, PayoutRequestResponse, PayoutSummary, PlatformOverview, PublicNetwork, PublicTripTrackingItem, RatingsResponse, RefundQueueItem, RefundRequestResult, RouteSummary, SaccoMpesaRotateResult, SaccoMpesaSaveResult, SaccoMpesaSummary, SaccoOperationsSummary, SaccoPlan, SaccoReconciliationReport, SaccoSummary, StaffInviteAcceptResult, StaffInviteCreated, StaffInviteListResponse, StaffInvitePreview, StaffListResponse, StaffRole, SubscriptionCheckoutResult, SubscriptionOrder, SubscriptionSummary, TripCancellationResult, TripLocation, TripManifest, TripProgress, TripSeatMap, TripSummary, UserSummary, VehicleCheckInput, VehicleCheckSummary, VehicleClass, VehicleMaintenanceResponse, VehicleServiceRecordSummary, VehicleSummary, WalkInSaleResult } from "@matatu/shared-types";

export { explainError } from "./friendly.js";
export { sessionRejected } from "./session.js";

export interface StoredApiSession {
  accessToken: string;
  expiresAt?: string;
  user?: UserSummary;
}

function browserSessionStorage(): Storage | null {
  if (typeof sessionStorage === "undefined") return null;
  return sessionStorage;
}

export function startSession(api: MatatuApiClient, key: string, session: StoredApiSession): void {
  api.setToken(session.accessToken);
  browserSessionStorage()?.setItem(key, JSON.stringify(session));
}

export function resumeSession(api: MatatuApiClient, key: string): boolean {
  const raw = browserSessionStorage()?.getItem(key);
  if (!raw) return false;
  try {
    const session = JSON.parse(raw) as StoredApiSession;
    if (!session.accessToken) return false;
    api.setToken(session.accessToken);
    return true;
  } catch {
    browserSessionStorage()?.removeItem(key);
    return false;
  }
}

export function endSession(api: MatatuApiClient, key: string): void {
  api.setToken(undefined);
  browserSessionStorage()?.removeItem(key);
}

export function sessionToken(key: string): string | null {
  const raw = browserSessionStorage()?.getItem(key);
  if (!raw) return null;
  try {
    const session = JSON.parse(raw) as StoredApiSession;
    return session.accessToken || null;
  } catch {
    return null;
  }
}

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
    public readonly retryable = false
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  fetcher?: typeof fetch;
  token?: string;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

const defaultTimeoutMs = 15_000;
const defaultRetries = 2;
const defaultRetryDelayMs = 300;
const maxRetryAfterMs = 10_000;

class RequestTimeoutError extends Error {}

export class MatatuApiClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private token: string | undefined;
  private refresher: (() => Promise<boolean>) | undefined;

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetcher = options.fetcher ?? fetch.bind(globalThis);
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.retries = Math.max(0, options.retries ?? defaultRetries);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? defaultRetryDelayMs);
  }

  setToken(token: string | undefined) { this.token = token; }

  /** Renews the access token once when a request is rejected with 401. */
  setRefresher(refresher: (() => Promise<boolean>) | undefined) { this.refresher = refresher; }

  health() { return this.request<{ status: string; service: string; timestamp: string }>("/api/v1/health/live"); }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    const response = await this.execute(path, init, "application/json", timeoutMs);
    const body = await response.json().catch(() => ({})) as ApiEnvelope<T> & { error?: string | { code?: string; message?: string } };
    if (!response.ok) throw this.errorFor(response, body.error);
    return body.data;
  }

  private async requestEnvelope<T>(path: string, init: RequestInit = {}): Promise<{ data: T } & Record<string, unknown>> {
    const response = await this.execute(path, init, "application/json");
    const body = await response.json().catch(() => ({})) as { data?: T; error?: string | { code?: string; message?: string } };
    if (!response.ok) throw this.errorFor(response, body.error);
    return body as { data: T } & Record<string, unknown>;
  }

  private async requestText(path: string): Promise<string> {
    const response = await this.execute(path, {}, "text/csv");
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string | { code?: string; message?: string } };
      throw this.errorFor(response, body.error);
    }
    return response.text();
  }

  private async execute(path: string, init: RequestInit, accept: string, timeoutMs?: number): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const safeToRetry = method === "GET" || method === "HEAD";
    const maxAttempts = safeToRetry ? this.retries + 1 : 1;
    // Sign-in endpoints carry their own credential; retrying them after a
    // refresh would either loop or mask a bad password.
    const renewsItself = path === "/api/v1/auth/login" || path === "/api/v1/auth/register" || path === "/api/v1/auth/refresh" || path === "/api/v1/auth/invites/accept";
    let lastNetworkError: unknown;
    let refreshed = false;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let response: Response;
      try {
        response = await this.send(path, init, accept, timeoutMs);
      } catch (cause) {
        lastNetworkError = cause;
        if (attempt + 1 >= maxAttempts) break;
        await this.waitBeforeRetry(attempt);
        continue;
      }
      if (response.status === 401 && this.refresher && !refreshed && !renewsItself) {
        refreshed = true;
        let renewed = false;
        try {
          renewed = await this.refresher();
        } catch {
          renewed = false;
        }
        if (renewed) {
          await response.body?.cancel().catch(() => undefined);
          attempt -= 1;
          continue;
        }
      }
      if (safeToRetry && attempt + 1 < maxAttempts && this.isRetryableStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        await this.waitBeforeRetry(attempt, response);
        continue;
      }
      return response;
    }

    const timedOut = lastNetworkError instanceof RequestTimeoutError;
    throw new ApiClientError(
      0,
      timedOut ? "REQUEST_TIMEOUT" : "NETWORK_ERROR",
      timedOut ? "The server did not respond in time. Try again." : "Unable to reach the server. Check your connection and try again.",
      undefined,
      true
    );
  }

  private async send(path: string, init: RequestInit, accept: string, timeoutMs?: number): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Accept", accept);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs ?? this.timeoutMs);

    try {
      return await this.fetcher(`${this.baseUrl}${path}`, { ...init, headers, signal: controller.signal });
    } catch (cause) {
      if (timedOut) throw new RequestTimeoutError("Request timed out");
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  private isRetryableStatus(status: number) { return status === 429 || status >= 500; }

  private errorFor(response: Response, error: string | { code?: string; message?: string } | undefined) {
    const code = typeof error === "string" ? "HTTP_ERROR" : error?.code ?? "HTTP_ERROR";
    const message = typeof error === "string" ? error : error?.message ?? "Request failed";
    return new ApiClientError(response.status, code, message, response.headers.get("x-request-id") ?? undefined, this.isRetryableStatus(response.status));
  }

  private async waitBeforeRetry(attempt: number, response?: Response) {
    const retryAfterSeconds = Number(response?.headers.get("retry-after"));
    const hintedDelay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
      ? Math.min(retryAfterSeconds * 1000, maxRetryAfterMs)
      : 0;
    await new Promise((resolve) => setTimeout(resolve, hintedDelay || this.retryDelayMs * 2 ** attempt));
  }

  login(phone: string, password: string) { return this.request<{ accessToken: string; refreshToken: string; expiresAt: string; user: UserSummary }>("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ phone, password }) }); }
  registerPassenger(input: { name: string; phone: string; password: string }) { return this.request<{ accessToken: string; refreshToken: string; expiresAt: string; user: UserSummary }>("/api/v1/auth/register", { method: "POST", body: JSON.stringify(input) }); }
  requestAdminAccess(input: { name: string; phone: string; password: string; email?: string; saccoName: string; saccoRegistration: string }) { return this.request<AdminAccessRequestResult>("/api/v1/admin-access/requests", { method: "POST", body: JSON.stringify(input) }); }
  adminAccessStatus(requestCode: string) { return this.request<AdminAccessStatus>("/api/v1/admin-access/status", { method: "POST", body: JSON.stringify({ requestCode }) }); }
  adminAccessRequests() { return this.request<AdminAccessRequestSummary[]>("/api/v1/admin-access/requests"); }
  reviewAdminAccessRequest(requestId: string, decision: "approve" | "reject", message?: string) { return this.request<AdminAccessActivationResult | { status: "REJECTED" }>(`/api/v1/admin-access/requests/${encodeURIComponent(requestId)}/${decision}`, { method: "POST", body: JSON.stringify(message ? { message } : {}) }); }
  reissueAdminInvitation(requestId: string) { return this.request<AdminAccessActivationResult>(`/api/v1/admin-access/requests/${encodeURIComponent(requestId)}/invitation/reissue`, { method: "POST" }); }
  activateAdminAccess(activationCode: string) { return this.request<{ status: "ACTIVATED"; saccoId: string }>("/api/v1/admin-access/activate", { method: "POST", body: JSON.stringify({ activationCode }) }); }
  revokeAdminInvitation(requestId: string) { return this.request<{ status: "APPROVED"; revoked: true }>(`/api/v1/admin-access/requests/${encodeURIComponent(requestId)}/invitation/revoke`, { method: "POST" }); }
  issueAdminPasswordResetLink(requestId: string) { return this.request<AdminPasswordResetLinkResult>(`/api/v1/admin-access/requests/${encodeURIComponent(requestId)}/password-reset/link`, { method: "POST" }); }
  requestPasswordReset(phone: string) { return this.request<{ message: string }>("/api/v1/admin-access/password-reset/request", { method: "POST", body: JSON.stringify({ phone }) }); }
  confirmPasswordReset(input: { phone: string; code: string; password: string }) { return this.request<{ message: string }>("/api/v1/admin-access/password-reset/confirm", { method: "POST", body: JSON.stringify(input) }); }
  refresh(refreshToken: string) { return this.request<{ accessToken: string; refreshToken: string; expiresAt: string }>("/api/v1/auth/refresh", { method: "POST", body: JSON.stringify({ refreshToken }) }); }
  me() { return this.request<UserSummary & { memberships: Array<{ saccoId: string; status: string }> }>("/api/v1/auth/me"); }
  sacco(saccoId: string) { return this.request<SaccoSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}`); }
  saccoSummary(saccoId: string) { return this.request<SaccoOperationsSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/summary`); }
  platformOverview() { return this.request<PlatformOverview>("/api/v1/saccos"); }
  createSacco(input: { name: string; registration: string; plan?: SaccoPlan; admin: { phone: string; displayName: string } }) { return this.request<CreateSaccoResult>("/api/v1/saccos", { method: "POST", body: JSON.stringify(input) }); }
  staff(saccoId: string) { return this.request<StaffListResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/staff`); }
  staffInvites(saccoId: string) { return this.request<StaffInviteListResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/staff/invites`); }
  createStaffInvite(saccoId: string, input: { role: StaffRole; phone: string; displayName: string; licenseNo?: string }) { return this.request<StaffInviteCreated>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/staff/invites`, { method: "POST", body: JSON.stringify(input) }); }
  revokeStaffInvite(saccoId: string, inviteId: string) { return this.request<{ id: string; revoked: boolean }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/staff/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }); }
  updateStaffStatus(saccoId: string, userId: string, status: "ACTIVE" | "SUSPENDED" | "REMOVED") { return this.request<{ userId: string; status: "ACTIVE" | "SUSPENDED" | "REMOVED" }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/staff/${encodeURIComponent(userId)}`, { method: "PATCH", body: JSON.stringify({ status }) }); }
  assignDriver(saccoId: string, vehicleId: string, driverId: string) { return this.request<{ vehicleId: string; driverId: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles/${encodeURIComponent(vehicleId)}/drivers`, { method: "POST", body: JSON.stringify({ driverId }) }); }
  unassignDriver(saccoId: string, vehicleId: string, driverId: string) { return this.request<{ vehicleId: string; driverId: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles/${encodeURIComponent(vehicleId)}/drivers/${encodeURIComponent(driverId)}`, { method: "DELETE" }); }
  previewStaffInvite(token: string) { return this.request<StaffInvitePreview>("/api/v1/auth/invites/preview", { method: "POST", body: JSON.stringify({ token }) }); }
  acceptStaffInvite(input: { token: string; password: string }) { return this.request<StaffInviteAcceptResult>("/api/v1/auth/invites/accept", { method: "POST", body: JSON.stringify(input) }); }
  paymentsReadiness() { return this.request<PaymentsReadiness>("/api/v1/payments/integration"); }
  probeMpesaCredentials() { return this.request<MpesaProbeResult>("/api/v1/payments/integration/probe", { method: "POST" }); }
  vehicles(saccoId: string) { return this.request<VehicleSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles`); }
  createVehicle(saccoId: string, input: { fleetNumber: string; plateNumber: string; capacity: number; vehicleClass?: VehicleClass; modelName?: string }) { return this.request<VehicleSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles`, { method: "POST", body: JSON.stringify(input) }); }
  subscription(saccoId: string) { return this.request<SubscriptionSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/subscription`); }
  startSubscriptionCheckout(saccoId: string, input: { phone: string; idempotencyKey: string }) { return this.request<SubscriptionCheckoutResult>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/subscription/checkout`, { method: "POST", body: JSON.stringify(input) }); }
  grantSubscription(saccoId: string, input: { note: string; vehiclePeak?: number }) { return this.request<{ order: SubscriptionOrder; summary: SubscriptionSummary }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/subscription/grant`, { method: "POST", body: JSON.stringify(input) }); }
  vehicleChecks(saccoId: string, options?: { vehicleId?: string; limit?: number }) {
    const query = new URLSearchParams();
    if (options?.vehicleId) query.set("vehicleId", options.vehicleId);
    if (options?.limit) query.set("limit", String(options.limit));
    const qs = query.toString() ? `?${query.toString()}` : "";
    return this.request<VehicleCheckSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles/checks${qs}`);
  }
  recordVehicleCheck(saccoId: string, vehicleId: string, input: VehicleCheckInput) { return this.request<VehicleCheckSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles/${encodeURIComponent(vehicleId)}/checks`, { method: "POST", body: JSON.stringify(input) }); }
  vehicleMaintenance(saccoId: string) { return this.request<VehicleMaintenanceResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles/maintenance`); }
  recordVehicleService(saccoId: string, vehicleId: string, input: { type: "SERVICE" | "REPAIR" | "TYRES" | "INSURANCE" | "INSPECTION" | "OTHER"; description: string; costMinor?: number; currency?: string; odometerKm?: number; servicedAt?: string; nextServiceAt?: string; nextServiceKm?: number }) { return this.request<VehicleServiceRecordSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/vehicles/${encodeURIComponent(vehicleId)}/maintenance`, { method: "POST", body: JSON.stringify(input) }); }
  routes(saccoId: string) { return this.request<RouteSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes`); }
  createRoute(saccoId: string, input: { name: string; origin: string; destination: string }) { return this.request<RouteSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes`, { method: "POST", body: JSON.stringify(input) }); }
  addRouteStage(saccoId: string, routeId: string, input: { name: string; sequence: number }) { return this.request<{ id: string; routeId: string; name: string; sequence: number }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes/${encodeURIComponent(routeId)}/stages`, { method: "POST", body: JSON.stringify(input) }); }
  createFare(saccoId: string, routeId: string, input: { fromStageId: string; toStageId: string; amountMinor: number; currency: string; daysOfWeek: number[] }) { return this.request<{ id: string; routeId: string; fromStageId: string; toStageId: string; amountMinor: number; currency: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/routes/${encodeURIComponent(routeId)}/fares`, { method: "POST", body: JSON.stringify(input) }); }
  trips(saccoId: string) { return this.request<TripSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips`); }
  createTrip(saccoId: string, input: { routeId: string; vehicleId: string; driverId: string; scheduledAt: string }) { return this.request<TripSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips`, { method: "POST", body: JSON.stringify(input) }); }
  discoveryNetworks() { return this.request<PublicNetwork[]>("/api/v1/discovery/networks"); }
  discoveryRoutes(saccoId: string, from?: string, to?: string) { const query = new URLSearchParams(); if (from) query.set("from", from); if (to) query.set("to", to); return this.request<RouteSummary[]>(`/api/v1/discovery/saccos/${encodeURIComponent(saccoId)}/routes?${query}`); }
  discoveryTrips(saccoId: string, from?: string, to?: string) { const query = new URLSearchParams(); if (from) query.set("from", from); if (to) query.set("to", to); return this.request<PassengerTripSummary[]>(`/api/v1/discovery/saccos/${encodeURIComponent(saccoId)}/trips?${query}`); }
  discoveryActiveTracking(saccoId: string) { return this.request<PublicTripTrackingItem[]>(`/api/v1/discovery/saccos/${encodeURIComponent(saccoId)}/tracking/active`); }
  updateTripStatus(saccoId: string, tripId: string, status: "BOARDING" | "IN_TRANSIT" | "COMPLETED" | "CANCELLED") { return this.request<TripSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/status`, { method: "PATCH", body: JSON.stringify({ status }) }); }
  cancelTrip(saccoId: string, tripId: string) { return this.request<TripCancellationResult>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/status`, { method: "PATCH", body: JSON.stringify({ status: "CANCELLED" }) }); }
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
  createBooking(saccoId: string, tripId: string, input: { seats: number; idempotencyKey: string; fromStageId: string; toStageId: string; seatNumbers?: number[] }) { return this.request<BookingSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings`, { method: "POST", body: JSON.stringify(input) }); }
  async createWalkInBooking(saccoId: string, tripId: string, input: { seats: number; idempotencyKey: string; fromStageId: string; toStageId: string; seatNumbers?: number[]; passengerPhone: string; passengerName?: string; cashCollectedMinor?: number }): Promise<WalkInSaleResult> {
    const envelope = await this.requestEnvelope<BookingSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/walk-in`, { method: "POST", body: JSON.stringify(input) });
    return {
      booking: envelope.data,
      boardingPass: (envelope.boardingPass as WalkInSaleResult["boardingPass"]) ?? null,
      idempotent: envelope.idempotent === true
    };
  }
  tripSeats(saccoId: string, tripId: string, options?: { fromStageId?: string; toStageId?: string }) {
    const query = new URLSearchParams();
    if (options?.fromStageId) query.set("fromStageId", options.fromStageId);
    if (options?.toStageId) query.set("toStageId", options.toStageId);
    const qs = query.toString() ? `?${query.toString()}` : "";
    return this.request<TripSeatMap>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/seats${qs}`);
  }
  bookingDetail(saccoId: string, tripId: string, bookingId: string) { return this.request<BookingDetail>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}`); }
  issueBoardingPass(saccoId: string, tripId: string, bookingId: string) { return this.request<BoardingPassSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}/pass`, { method: "POST" }); }
  verifyBoardingPass(saccoId: string, tripId: string, input: { token: string; seatNumbers?: number[] }) { return this.request<BoardingVerification>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/boarding/verify`, { method: "POST", body: JSON.stringify(input) }); }
  refundBooking(saccoId: string, tripId: string, bookingId: string, reason?: string) { return this.request<RefundRequestResult>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}/refund`, { method: "POST", body: JSON.stringify(reason ? { reason } : {}) }); }
  reviewRefund(saccoId: string, tripId: string, bookingId: string, refundId: string, input: { status: "APPROVED" | "REJECTED" | "PAID"; note?: string }) { return this.request<BookingRefundSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}/refund/${encodeURIComponent(refundId)}`, { method: "PATCH", body: JSON.stringify(input) }); }
  transferBooking(saccoId: string, tripId: string, bookingId: string, targetTripId: string) { return this.request<BookingDetail>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}/transfer`, { method: "POST", body: JSON.stringify({ targetTripId }) }); }
  myBookings(saccoId: string, status?: string) {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.request<BookingDetail[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/bookings/mine${query}`);
  }
  tripManifest(saccoId: string, tripId: string) { return this.request<TripManifest>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/manifest`); }
  fleetRadar(saccoId: string) { return this.request<FleetRadarItem[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/tracking/fleet/radar`); }
  tripProgress(saccoId: string, tripId: string) { return this.request<TripProgress>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/progress`); }
  operationsAlerts(saccoId: string) { return this.request<OperationsAlertsResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/operations/alerts`); }
  refundQueue(saccoId: string, status?: string) {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.request<RefundQueueItem[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/operations/refunds${query}`);
  }
  operationsAnalytics(saccoId: string, options?: { from?: string; to?: string }) {
    const query = new URLSearchParams();
    if (options?.from) query.set("from", options.from);
    if (options?.to) query.set("to", options.to);
    const qs = query.toString() ? `?${query.toString()}` : "";
    return this.request<OperationsAnalytics>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/operations/analytics${qs}`);
  }
  operationsCsv(saccoId: string, dataset: OperationsExportDataset, options?: { from?: string; to?: string }) {
    const query = new URLSearchParams({ dataset });
    if (options?.from) query.set("from", options.from);
    if (options?.to) query.set("to", options.to);
    return this.requestText(`/api/v1/saccos/${encodeURIComponent(saccoId)}/operations/analytics/export?${query.toString()}`);
  }
  financialLedger(saccoId: string) { return this.request<{ summary: FinancialLedgerSummary; entries: FinancialLedgerEntry[] }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/ledger`); }
  disbursePayout(saccoId: string, input: { phone: string; amountMinor: number; remarks: string; accountType: "VEHICLE_OWNER_PAYOUT" | "DRIVER_DAILY_ALLOWANCE"; idempotencyKey: string }) { return this.request<PayoutRequestResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/disburse`, { method: "POST", body: JSON.stringify(input) }); }
  payouts(saccoId: string) { return this.request<PayoutSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/payouts`); }
  approvePayout(saccoId: string, payoutId: string) { return this.request<{ payout: PayoutSummary; message: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/payouts/${encodeURIComponent(payoutId)}/approve`, { method: "POST" }); }
  reconcilePayout(saccoId: string, payoutId: string, input: { resolution: "PAID" | "FAILED"; note: string }) { return this.request<PayoutSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/payouts/${encodeURIComponent(payoutId)}/reconcile`, { method: "PATCH", body: JSON.stringify(input) }); }
  saccoMpesaSettings(saccoId: string) { return this.request<SaccoMpesaSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa`); }
  saveSaccoMpesaSettings(saccoId: string, input: { environment: "sandbox" | "production"; shortCode: string; shortCodeType: MpesaShortCodeType; consumerKey: string; consumerSecret: string; passkey: string; initiatorName?: string; securityCredential?: string }) { return this.request<SaccoMpesaSaveResult>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa`, { method: "PUT", body: JSON.stringify(input) }); }
  probeSaccoMpesa(saccoId: string) { return this.request<MpesaProbeResult>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa/probe`, { method: "POST" }); }
  registerSaccoC2bUrls(saccoId: string) { return this.request<{ registered: boolean; shortCode: string; description: string }>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa/register-c2b`, { method: "POST" }); }
  rotateSaccoMpesaToken(saccoId: string) { return this.request<SaccoMpesaRotateResult>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa/rotate-token`, { method: "POST" }); }
  disableSaccoMpesa(saccoId: string) { return this.request<SaccoMpesaSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa/disable`, { method: "POST" }); }
  saccoReconciliation(saccoId: string, days = 7) { return this.request<SaccoReconciliationReport>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/payments/mpesa/reconciliation?days=${days}`); }
  incidents(saccoId: string) { return this.request<IncidentReportSummary[]>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/incidents`); }
  reportIncident(saccoId: string, input: { tripId?: string; vehicleId?: string; category: string; severity?: string; description: string; latitude?: number; longitude?: number }) { return this.request<IncidentReportSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/incidents`, { method: "POST", body: JSON.stringify(input) }); }
  resolveIncident(saccoId: string, incidentId: string, input: { status: "INVESTIGATING" | "RESOLVED" | "DISMISSED"; resolution: string }) { return this.request<IncidentReportSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/incidents/${encodeURIComponent(incidentId)}/resolve`, { method: "PATCH", body: JSON.stringify(input) }); }
  passengers(saccoId: string) { return this.request<PassengerListResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/passengers`); }
  drivers(saccoId: string) { return this.request<DriverListResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/drivers`); }
  paymentTransactions(saccoId: string, options?: { status?: string; from?: string; to?: string }) {
    const query = new URLSearchParams();
    if (options?.status) query.set("status", options.status);
    if (options?.from) query.set("from", options.from);
    if (options?.to) query.set("to", options.to);
    const qs = query.toString() ? `?${query.toString()}` : "";
    return this.request<PaymentTransactionsResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/finance/payments${qs}`);
  }
  notifications(saccoId: string) { return this.request<NotificationsResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/operations/notifications`); }
  ratings(saccoId: string) { return this.request<RatingsResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/ratings`); }
  mfaStatus() { return this.request<MfaStatus>("/api/v1/auth/mfa/status"); }
  mfaEnroll() { return this.request<MfaEnrollment>("/api/v1/auth/mfa/enroll", { method: "POST" }); }
  mfaVerifyEnrollment(code: string) { return this.request<MfaEnrollmentResult>("/api/v1/auth/mfa/verify-enrollment", { method: "POST", body: JSON.stringify({ code }) }); }
  mfaChallenge(scope: MfaScope, code: string) { return this.request<MfaChallengeResult>("/api/v1/auth/mfa/challenge", { method: "POST", body: JSON.stringify({ scope, code }) }); }
  mfaRegenerateRecoveryCodes(code: string) { return this.request<MfaRecoveryCodesResult>("/api/v1/auth/mfa/recovery-codes/regenerate", { method: "POST", body: JSON.stringify({ code }) }); }
  mfaDisable(code: string) { return this.request<MfaStatus>("/api/v1/auth/mfa/disable", { method: "POST", body: JSON.stringify({ code }) }); }
  myDriverRatings(saccoId: string) { return this.request<RatingsResponse>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/ratings/mine`); }
  submitRating(saccoId: string, payload: { bookingId: string; stars: number; comment?: string }) { return this.request<DriverRatingItem>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/ratings`, { method: "POST", body: JSON.stringify(payload) }); }
  initiateMpesa(saccoId: string, tripId: string, bookingId: string, phone: string, idempotencyKey: string) { return this.request<PaymentSummary>(`/api/v1/saccos/${encodeURIComponent(saccoId)}/trips/${encodeURIComponent(tripId)}/bookings/${encodeURIComponent(bookingId)}/payments/stk`, { method: "POST", body: JSON.stringify({ phone, idempotencyKey }) }); }
  exportMyData() { return this.request<PassengerDataExport>("/api/v1/me/data-export"); }
  eraseMyAccount(input: { password: string; confirmation: "DELETE" }) { return this.request<AccountErasureResult>("/api/v1/me/erasure", { method: "POST", body: JSON.stringify(input) }); }
  assistantStatus() { return this.request<AssistantStatus>("/api/v1/assistant/status"); }
  assistantHistory(saccoId: string) { return this.request<AssistantHistory>(`/api/v1/assistant/history?saccoId=${encodeURIComponent(saccoId)}`); }
  /** The model can take several round-trips, so this one waits longer than the default. */
  assistantChat(saccoId: string, message: string) { return this.request<AssistantReply>("/api/v1/assistant/chat", { method: "POST", body: JSON.stringify({ saccoId, message }) }, 90_000); }
  assistantConfirmAction(saccoId: string, actionId: string) { return this.request<AssistantActionOutcome>(`/api/v1/assistant/actions/${encodeURIComponent(actionId)}/submit`, { method: "POST", body: JSON.stringify({ saccoId }) }); }
  assistantCancelAction(saccoId: string, actionId: string) { return this.request<AssistantActionOutcome>(`/api/v1/assistant/actions/${encodeURIComponent(actionId)}/cancel`, { method: "POST", body: JSON.stringify({ saccoId }) }); }
}
