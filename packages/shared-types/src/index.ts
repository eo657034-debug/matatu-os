export type UserRole = "CREATOR" | "SACCO_ADMIN" | "DISPATCHER" | "CONDUCTOR" | "DRIVER" | "PASSENGER";
export type VehicleClass = "FOURTEEN_SEATER" | "MINIBUS" | "BUS" | "SHUTTLE";
export type TripStatus = "SCHEDULED" | "BOARDING" | "IN_TRANSIT" | "COMPLETED" | "CANCELLED";
export type BookingStatus = "HELD" | "CONFIRMED" | "CANCELLED" | "EXPIRED";
export type BookingSource = "ONLINE_APP" | "WALK_IN_CASH" | "STAGE_DESK";
export type PaymentStatus = "PENDING" | "VERIFIED" | "FAILED" | "REFUNDED";

export interface UserSummary { id: string; displayName: string; role: UserRole; phone?: string; }
export type SaccoPlan = "BASIC" | "PREMIUM";
export type SaccoFeature =
  | "fleet_map_tracking"
  | "analytics_exports"
  | "finance_ledger_payouts"
  | "incidents_crm";

// Canonical plan entitlement map for the UI. Core transactional flows (booking, payment, driver
// GPS writes, passenger tracking, ratings) are always available and are intentionally omitted.
// The backend mirrors this in entitlements.ts; platform CREATOR oversight is never gated by plan.
export const PLAN_FEATURES: Record<SaccoPlan, SaccoFeature[]> = {
  BASIC: [],
  PREMIUM: ["fleet_map_tracking", "analytics_exports", "finance_ledger_payouts", "incidents_crm"]
};

export const FEATURE_LABELS: Record<SaccoFeature, string> = {
  fleet_map_tracking: "Live GPS fleet map & tracking",
  analytics_exports: "Operations analytics & CSV exports",
  finance_ledger_payouts: "Finance ledger & payouts",
  incidents_crm: "Incidents & passenger/driver CRM"
};

export function planHasFeature(plan: SaccoPlan, feature: SaccoFeature): boolean {
  return PLAN_FEATURES[plan]?.includes(feature) ?? false;
}

export interface SaccoSummary { id: string; name: string; registration: string; active: boolean; plan: SaccoPlan; createdAt: string; }
/** Active SACCO a signed-in person can choose by name. No money, phones, or plan data. */
export interface PublicNetwork { id: string; name: string; registration: string; }
export interface VehicleSummary {
  id: string;
  fleetNumber: string;
  plateNumber: string;
  capacity: number;
  vehicleClass?: VehicleClass;
  modelName?: string | null;
  active: boolean;
  assignments?: Array<{ driverId: string; driver: { user: { displayName: string } } }>;
}
export interface Stage { id: string; routeId: string; name: string; sequence: number; latitude: number | null; longitude: number | null; }
export interface RouteSummary { id: string; saccoId: string; name: string; origin: string; destination: string; active: boolean; stages?: Stage[]; }
export interface TripSummary { id: string; saccoId: string; routeId: string; vehicleId: string; driverId: string; status: TripStatus; scheduledAt: string; startedAt: string | null; completedAt: string | null; }
export interface PassengerTripSummary extends TripSummary {
  route: RouteSummary & { stages: Stage[] };
  vehicle: Pick<VehicleSummary, "id" | "fleetNumber" | "plateNumber" | "capacity"> & { vehicleClass?: VehicleClass; modelName?: string | null };
  driver: { user: { displayName: string } };
}
export interface FareQuote { routeId: string; fromStageId: string; toStageId: string; timeZone: "Africa/Nairobi"; asOf: string; currentFare: { amountMinor: number; currency: string; ruleId: string } | null; dailyEstimate: { minimumMinor: number; maximumMinor: number; currency: string; ruleCount: number }; }
export interface StageSegmentSummary {
  fromSequence: number;
  toSequence: number;
  fromStageId: string;
  toStageId: string;
  reservedSeats: number;
  availableSeats: number;
}

export interface CapacitySummary {
  tripId: string;
  status: TripStatus;
  capacity: number;
  reservedSeats: number;
  availableSeats: number;
  asOf: string;
  fromStageId?: string;
  toStageId?: string;
  segments?: StageSegmentSummary[];
}
export interface TripLocation { id: string; tripId: string; clientEventId: string; latitude: number; longitude: number; accuracyM: number | null; recordedAt: string; }
export interface LocationFreshness { tripId: string; status: TripStatus; location: TripLocation | null; isFresh: boolean; freshnessWindowSeconds?: number; }
export interface BookingSummary {
  id: string;
  reference: string;
  passengerId: string;
  tripId: string;
  seats: number;
  source: BookingSource;
  status: BookingStatus;
  holdExpiresAt: string | null;
  fareAmountMinor: number | null;
  currency: string;
  confirmedAt?: string | null;
  seatNumbers?: number[];
}

export type TripSeatStatus = "AVAILABLE" | "OCCUPIED";
export interface TripSeatMap {
  tripId: string;
  capacity: number;
  fromStageId: string;
  toStageId: string;
  asOf: string;
  seats: Array<{ seatNumber: number; status: TripSeatStatus }>;
  availableSeatNumbers: number[];
  occupiedSeatNumbers: number[];
  availableSeats: number;
  unassignedSeats: number;
}

export type BoardingPassStatus = "ACTIVE" | "USED" | "REVOKED";
export type RefundStatus = "REQUESTED" | "APPROVED" | "REJECTED" | "PAID";
export type RefundPolicy = "FULL" | "HALF" | "NONE";

export interface BoardingPassSummary {
  status: BoardingPassStatus;
  issuedAt: string;
  usedAt: string | null;
  usedByUserId: string | null;
  token: string;
}

export interface BookingSeatAssignment {
  seatNumber: number;
  boardedAt: string | null;
  boardingStageId: string | null;
}

export interface BookingRefundSummary {
  id: string;
  status: RefundStatus;
  amountMinor: number;
  currency: string;
  policy: RefundPolicy;
  reason: string | null;
  requestedAt: string;
  reviewedAt: string | null;
  paidAt: string | null;
}

export interface RefundRequestResult {
  refund: BookingRefundSummary;
  explanation: string;
}

export interface RefundQueueItem extends BookingRefundSummary {
  bookingId: string;
  tripId: string;
  bookingReference: string;
  passengerName: string;
  routeName: string;
  departureAt: string;
}

export interface BookingDetail extends BookingSummary {
  fromStageId: string | null;
  toStageId: string | null;
  trip: {
    id: string;
    status: TripStatus;
    scheduledAt: string;
    route: { id: string; name: string; origin: string; destination: string };
    vehicle: { fleetNumber: string; plateNumber: string };
  };
  seatAssignments: BookingSeatAssignment[];
  boardingPass: BoardingPassSummary | null;
  refunds: BookingRefundSummary[];
  rating: { stars: number; createdAt: string } | null;
}

export interface BoardingVerification {
  tripId: string;
  bookingId: string;
  bookingReference: string;
  passengerName: string;
  seatNumbers: number[];
  fromStage: string;
  toStage: string;
  boardedAt: string;
  alreadyBoarded: boolean;
}

export interface PassengerManifestItem {
  bookingReference: string;
  passengerName: string;
  passengerPhone: string;
  seats: number;
  seatNumbers: number[];
  boardedSeatNumbers: number[];
  boardingStatus: "NOT_BOARDED" | "PARTIAL" | "BOARDED";
  boardedAt: string | null;
  fromStage: string;
  toStage: string;
  source: BookingSource;
  fareAmountMinor: number | null;
  currency: string;
  confirmedAt: string | null;
}

export interface TripManifest {
  manifestGeneratedAt: string;
  tripId: string;
  status: TripStatus;
  scheduledAt: string;
  route: { id: string; name: string; origin: string; destination: string };
  vehicle: { plateNumber: string; fleetNumber: string; capacity: number };
  driver: { name: string; phone: string };
  summary: { totalPassengers: number; totalSeatsBooked: number; totalBoardedSeats: number; capacity: number; totalCollectedMinor: number; currency: string | null };
  passengers: PassengerManifestItem[];
}

export interface SaccoOperationsSummary {
  sacco: SaccoSummary;
  counts: {
    activeVehicles: number;
    activeRoutes: number;
    totalTrips: number;
    verifiedTransactions: number;
  };
  revenue: {
    totalVerifiedMinor: number;
    currency: string;
  };
}

export interface PlatformSaccoListItem {
  id: string;
  name: string;
  registration: string;
  active: boolean;
  plan: SaccoPlan;
  createdAt: string;
  counts: {
    activeVehicles: number;
    activeRoutes: number;
    totalTrips: number;
    liveTrips: number;
  };
  quality: { averageStars: number | null; ratingCount: number };
  revenue: { verifiedMinor: number; verifiedTransactions: number; currency: string };
}

export interface PlatformOverview {
  generatedAt: string;
  currency: string;
  totals: {
    saccos: number;
    activeSaccos: number;
    activeVehicles: number;
    activeRoutes: number;
    liveTrips: number;
    verifiedRevenueMinor: number;
  };
  saccos: PlatformSaccoListItem[];
}

export interface PaymentsReadiness {
  environment: "sandbox" | "production";
  nodeEnv: string;
  stk: {
    configured: boolean;
    consumerKey: boolean;
    consumerSecret: boolean;
    shortCode: boolean;
    passkey: boolean;
    callbackUrl: boolean;
    callbackUrlSecure: boolean;
  };
  b2c: {
    configured: boolean;
    initiatorName: boolean;
    securityCredential: boolean;
    resultUrl: boolean;
    resultUrlSecure: boolean;
    queueTimeoutUrl: boolean;
    queueTimeoutUrlSecure: boolean;
  };
  callback: { tokenConfigured: boolean };
  payoutMode: "disabled" | "simulated" | "live";
}

export interface MpesaProbeResult {
  configured: boolean;
  ok: boolean;
  environment: "sandbox" | "production";
  message: string;
}

export type IncidentSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
export type IncidentStatus = "REPORTED" | "INVESTIGATING" | "RESOLVED" | "DISMISSED";
export type LedgerAccountType = "SACCO_REVENUE_SHARE" | "VEHICLE_OWNER_PAYOUT" | "DRIVER_DAILY_ALLOWANCE" | "PLATFORM_FEE";
export type PayoutStatus = "PENDING" | "PAID" | "FAILED" | "RECONCILIATION_REQUIRED";
export type PayoutMode = "LIVE" | "SIMULATED";

export interface FinancialLedgerSummary {
  saccoShareMinor: number;
  platformFeeMinor: number;
  ownerPayoutMinor: number;
  driverAllowanceMinor: number;
  payoutsSettledMinor: number;
}

export interface FinancialLedgerEntry {
  id: string;
  saccoId: string;
  tripId: string | null;
  paymentId: string | null;
  payoutId: string | null;
  accountType: LedgerAccountType;
  beneficiaryId: string | null;
  amountMinor: number;
  currency: string;
  reference: string;
  createdAt: string;
}

export interface PayoutSummary {
  id: string;
  saccoId: string;
  requestedById: string | null;
  provider: string;
  mode: PayoutMode;
  accountType: LedgerAccountType;
  phone: string;
  amountMinor: number;
  currency: string;
  remarks: string;
  status: PayoutStatus;
  idempotencyKey: string;
  conversationId: string | null;
  originatorConversationId: string | null;
  providerRef: string | null;
  resultCode: number | null;
  resultDescription: string | null;
  requestedAt: string;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PayoutRequestResponse {
  payout: PayoutSummary;
  message: string;
}

export interface IncidentReportSummary {
  id: string;
  saccoId: string;
  tripId: string | null;
  vehicleId: string | null;
  category: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  description: string;
  latitude: number | null;
  longitude: number | null;
  resolvedAt: string | null;
  resolution: string | null;
  createdAt: string;
  vehicle?: { fleetNumber: string; plateNumber: string } | null;
  reporter?: { displayName: string; role: string } | null;
}

export interface FleetRadarItem {
  tripId: string;
  status: TripStatus;
  scheduledAt: string;
  route: { name: string; origin: string; destination: string };
  vehicle: { fleetNumber: string; plateNumber: string; vehicleClass?: VehicleClass; modelName?: string | null; capacity: number };
  driver: { name: string; phone: string };
  location: TripLocation | null;
  isFresh: boolean;
  progress: TripProgress;
}

export interface PublicTripTrackingItem {
  tripId: string;
  status: TripStatus;
  route: { name: string; origin: string; destination: string };
  vehicle: { fleetNumber: string; plateNumber: string };
  location: { latitude: number; longitude: number; recordedAt: string } | null;
  isFresh: boolean;
  progress: TripProgress;
}

export interface PaymentSummary { id: string; bookingId: string; provider: string; status: PaymentStatus; amountMinor: number; currency: string; checkoutRequestId?: string | null; }

export type TripProgressBasis = "GPS" | "TRIP_STATE" | "UNAVAILABLE";
export type ScheduleStatus = "EARLY" | "ON_TIME" | "LATE" | "UNKNOWN";

export interface TripProgressStage {
  id: string;
  name: string;
  sequence: number;
  distanceKm: number | null;
  etaMinutes: number | null;
  etaAt: string | null;
}

export interface TripProgress {
  tripId: string;
  status: TripStatus;
  basis: TripProgressBasis;
  computedAt: string;
  progressPercent: number | null;
  travelledKm: number | null;
  remainingKm: number | null;
  speedKph: number | null;
  scheduleStatus: ScheduleStatus;
  startDelayMinutes: number | null;
  nextStage: TripProgressStage | null;
  destinationEtaMinutes: number | null;
  destinationEtaAt: string | null;
  upcomingStages: TripProgressStage[];
  message: string;
}

export type OperationsAlertSeverity = "CRITICAL" | "WARNING" | "INFO";
export type OperationsAlertCode =
  | "STALE_GPS"
  | "TRIP_NOT_STARTED"
  | "TRIP_LONG_RUNNING"
  | "UNRESOLVED_INCIDENT"
  | "PAYOUT_RECONCILIATION"
  | "UNMATCHED_PAYMENT"
  | "ROUTE_WITHOUT_FARE"
  | "VEHICLE_WITHOUT_DRIVER";

export interface OperationsAlert {
  id: string;
  code: OperationsAlertCode;
  severity: OperationsAlertSeverity;
  title: string;
  detail: string;
  entityType: "TRIP" | "INCIDENT" | "PAYOUT" | "PAYMENT" | "ROUTE" | "VEHICLE";
  entityId: string;
  tripId: string | null;
  createdAt: string;
  actionLabel: string;
  actionTarget: string;
}

export interface OperationsAlertsResponse {
  generatedAt: string;
  counts: { critical: number; warning: number; info: number; total: number };
  alerts: OperationsAlert[];
}

export interface OperationsRange {
  from: string;
  to: string;
  timeZone: "Africa/Nairobi";
  days: number;
}

export interface OperationsKpiSummary {
  trips: { total: number; scheduled: number; active: number; completed: number; cancelled: number };
  onTimeStarts: { measured: number; onTime: number; percentage: number | null };
  bookings: { confirmed: number; held: number; cancelled: number; expired: number; seatsSold: number; onlineSeats: number; walkInSeats: number };
  revenue: { verifiedMinor: number; cashMinor: number; mpesaMinor: number; currency: string | null };
  occupancy: { seatsOffered: number; seatsSold: number; percentage: number | null };
  passengers: { unique: number };
  incidents: { open: number; critical: number };
}

export interface RoutePerformanceRow {
  routeId: string;
  routeName: string;
  trips: number;
  completed: number;
  seatsSold: number;
  revenueMinor: number;
  currency: string | null;
  occupancyPercentage: number | null;
  onTimePercentage: number | null;
  averageStartDelayMinutes: number | null;
}

export interface DailyOperationsRow {
  date: string;
  trips: number;
  completed: number;
  seatsSold: number;
  revenueMinor: number;
  currency: string | null;
}

export interface OperationsAnalytics {
  range: OperationsRange;
  generatedAt: string;
  summary: OperationsKpiSummary;
  byRoute: RoutePerformanceRow[];
  daily: DailyOperationsRow[];
}

export type OperationsExportDataset = "summary" | "routes" | "daily" | "alerts";

export type MembershipStatus = "INVITED" | "ACTIVE" | "SUSPENDED" | "REMOVED";

export interface PassengerSummary {
  id: string;
  displayName: string;
  phone: string;
  registeredAt: string;
  totalTrips: number;
  completedTrips: number;
  activeBookings: number;
  totalPaidMinor: number;
  currency: string;
  lastTripAt: string | null;
}

export interface PassengerListResponse {
  generatedAt: string;
  total: number;
  passengers: PassengerSummary[];
}

export interface DriverAdminRow {
  id: string;
  userId: string;
  displayName: string;
  phone: string;
  licenseNo: string;
  verifiedAt: string | null;
  membershipStatus: MembershipStatus;
  assignedVehicles: Array<{ id: string; fleetNumber: string; plateNumber: string }>;
  assignedRoutes: string[];
}

export interface DriverListResponse {
  generatedAt: string;
  total: number;
  drivers: DriverAdminRow[];
}

export interface PaymentTransactionRow {
  id: string;
  provider: string;
  providerRef: string | null;
  merchantRequestId: string | null;
  phone: string | null;
  amountMinor: number;
  currency: string;
  status: PaymentStatus;
  createdAt: string;
  verifiedAt: string | null;
  bookingReference: string;
  passengerName: string;
  tripId: string;
  routeName: string;
  vehiclePlate: string | null;
}

export interface PaymentTotals {
  verifiedCount: number;
  verifiedMinor: number;
  pendingCount: number;
  pendingMinor: number;
  failedCount: number;
  refundedCount: number;
  mpesaMinor: number;
  cashMinor: number;
  currency: string;
}

export interface PaymentTransactionsResponse {
  generatedAt: string;
  totals: PaymentTotals;
  transactions: PaymentTransactionRow[];
}

export type NotificationKind =
  | "DRIVER_REGISTERED"
  | "PASSENGER_REGISTERED"
  | "PAYMENT_VERIFIED"
  | "PAYMENT_FAILED"
  | "UNMATCHED_PAYMENT"
  | "INCIDENT_REPORTED"
  | "INCIDENT_RESOLVED"
  | "TRIP_STALE_GPS"
  | "TRIP_NOT_STARTED"
  | "TRIP_LONG_RUNNING"
  | "VEHICLE_OFFLINE"
  | "PAYOUT_RECONCILIATION"
  | "ROUTE_WITHOUT_FARE";

export type NotificationSeverity = "INFO" | "SUCCESS" | "WARNING" | "CRITICAL";

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  detail: string;
  createdAt: string;
  actionTarget: string | null;
  actionLabel: string | null;
}

export interface NotificationsResponse {
  generatedAt: string;
  total: number;
  items: NotificationItem[];
}

export interface RatingDistribution { stars: number; count: number; }
export interface RatingAggregate { count: number; average: number; distribution: RatingDistribution[]; }
export interface DriverRatingItem {
  id: string;
  driverId: string;
  driverName: string;
  passengerName: string;
  tripId: string;
  bookingId: string;
  routeName: string | null;
  stars: number;
  comment: string | null;
  createdAt: string;
}
export interface DriverRatingSummary extends RatingAggregate { driverId: string; }
export interface RatingsResponse {
  generatedAt: string;
  overall: RatingAggregate;
  drivers?: DriverRatingSummary[];
  items: DriverRatingItem[];
}

export interface ApiError { code: string; message: string; }
export interface ApiEnvelope<T> { data: T; requestId?: string; }
export interface ApiErrorEnvelope { error: ApiError; }
