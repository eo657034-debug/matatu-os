export type UserRole = "CREATOR" | "SACCO_ADMIN" | "DISPATCHER" | "CONDUCTOR" | "TURNBOY" | "INSPECTOR" | "RELIEF_DRIVER" | "DRIVER" | "PASSENGER";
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

export type SubscriptionStatus = "PENDING" | "ACTIVE" | "EXPIRED" | "CANCELLED";
export type SubscriptionSource = "MPESA" | "MANUAL";

export interface SubscriptionTierSummary {
  label: string;
  minVehicles: number;
  maxVehicles: number | null;
  amountMinor: number;
}

export interface SubscriptionOrder {
  id: string;
  status: SubscriptionStatus;
  source: SubscriptionSource;
  vehiclePeak: number;
  amountMinor: number;
  currency: string;
  termDays: number;
  phoneMasked: string | null;
  receipt: string | null;
  failureReason: string | null;
  startsAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface SubscriptionSummary {
  saccoId: string;
  plan: SaccoPlan;
  status: SubscriptionStatus | "NONE";
  activeUntil: string | null;
  /** Premium granted by a platform administrator rather than a paid/granted term. */
  grandfathered: boolean;
  pending: { id: string; amountMinor: number; createdAt: string } | null;
  activeVehicles: number;
  peakVehicles: number;
  priceMinor: number;
  currency: string;
  termDays: number;
  tiers: SubscriptionTierSummary[];
  mpesaReady: boolean;
  orders: SubscriptionOrder[];
  serverTime: string;
}

export interface SubscriptionCheckoutResult {
  data: SubscriptionOrder;
  idempotent?: boolean;
  message?: string;
}

export type VehicleSubscriptionStatus = "PENDING_ACTIVATION" | "ACTIVE" | "GRACE" | "OVERDUE" | "CANCELLED";
export type VehicleBillingAssignmentStatus = "PENDING" | "ACTIVE" | "DECLINED" | "REVOKED";
export type VehicleBillingInvoiceKind = "ACTIVATION" | "RENEWAL";
export type VehicleBillingInvoiceStatus = "OPEN" | "PAID" | "OVERDUE" | "VOID" | "REFUNDED";
export type VehicleBillingPaymentStatus = "PENDING" | "SUCCESS" | "FAILED" | "REVERSED" | "REFUNDED";
export type VehicleBillingPayerMode = "DRIVER_FUNDED" | "SACCO_CONSOLIDATED" | "BOTH";

export interface VehicleBillingAssignmentSummary {
  id: string;
  vehicleId: string;
  driverId: string;
  driverName: string;
  status: VehicleBillingAssignmentStatus;
  proposedAt: string;
  acceptedAt: string | null;
  endedAt: string | null;
}

export interface VehicleBillingInvoiceSummary {
  id: string;
  invoiceNumber: string;
  vehicleId: string;
  kind: VehicleBillingInvoiceKind;
  status: VehicleBillingInvoiceStatus;
  periodStart: string;
  periodEnd: string;
  issuedAt: string;
  dueAt: string;
  graceEndsAt: string;
  amountMinor: number;
  currency: string;
  billingDriverId: string | null;
  receipt: string | null;
  paidAt: string | null;
}

export interface VehicleBillingPaymentSummary {
  id: string;
  invoiceId: string;
  status: VehicleBillingPaymentStatus;
  amountMinor: number;
  currency: string;
  receipt: string | null;
  payerRole: string | null;
  phoneMasked: string | null;
  failureReason: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface VehicleSubscriptionSummary {
  vehicleId: string;
  fleetNumber: string;
  plateNumber: string;
  status: VehicleSubscriptionStatus;
  amountMinor: number;
  currency: string;
  billingDriverId: string | null;
  billingDriverName: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  nextRenewalAt: string | null;
  graceEndsAt: string | null;
  activatedAt: string | null;
  outstandingInvoiceCount: number;
  outstandingAmountMinor: number;
  assignment: VehicleBillingAssignmentSummary | null;
  invoices: VehicleBillingInvoiceSummary[];
  payments: VehicleBillingPaymentSummary[];
  serverTime: string;
}

export interface VehicleBillingCheckoutResult {
  invoiceId: string;
  paymentId: string;
  status: VehicleBillingPaymentStatus;
  amountMinor: number;
  currency: string;
  idempotent?: boolean;
  message?: string;
}

export interface PlatformBillingSettingsSummary {
  priceMinor: number;
  currency: string;
  payerMode: VehicleBillingPayerMode;
  graceDays: number;
  reminderDaysBefore: number[];
  enabled: boolean;
  restrictOverdueFeatures: boolean;
  restrictableFeatures: string[];
  updatedAt: string | null;
}

export interface PlatformVehicleBillingOverview {
  generatedAt: string;
  currency: string;
  totals: {
    billableVehicles: number;
    activeSubscriptions: number;
    pendingActivation: number;
    grace: number;
    overdue: number;
    cancelled: number;
    mrrMinor: number;
    confirmedCollectionsMinor: number;
    outstandingMinor: number;
    overdueMinor: number;
    failedPaymentsMinor: number;
    refundedMinor: number;
  };
  settings: PlatformBillingSettingsSummary;
}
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
  odometerKm?: number | null;
  lastServiceAt?: string | null;
  serviceDueAt?: string | null;
  serviceDueKm?: number | null;
  assignments?: Array<{ driverId: string; driver: { user: { displayName: string } } }>;
}
export interface Stage { id: string; routeId: string; name: string; sequence: number; latitude: number | null; longitude: number | null; }
export interface VehicleCheckItem { key: string; label: string; ok: boolean; note: string | null; }
export interface VehicleCheckSummary {
  id: string;
  saccoId: string;
  vehicleId: string;
  tripId: string | null;
  fleetNumber: string;
  plateNumber: string;
  tripRouteName: string | null;
  reporterName: string;
  reporterRole: string;
  odometerKm: number | null;
  items: VehicleCheckItem[];
  defects: string | null;
  severity: IncidentSeverity | null;
  incidentId: string | null;
  createdAt: string;
}
export interface VehicleCheckInput {
  tripId?: string;
  odometerKm?: number;
  items: Array<{ key: string; label: string; ok: boolean; note?: string }>;
  defects?: string;
  severity?: IncidentSeverity;
}
export interface VehicleServiceRecordSummary {
  id: string;
  vehicleId: string;
  fleetNumber: string;
  plateNumber: string;
  type: string;
  description: string;
  costMinor: number | null;
  currency: string;
  odometerKm: number | null;
  servicedAt: string;
  recordedByName: string | null;
  createdAt: string;
}
export interface VehicleMaintenanceVehicle {
  id: string;
  fleetNumber: string;
  plateNumber: string;
  active: boolean;
  odometerKm: number | null;
  lastServiceAt: string | null;
  serviceDueAt: string | null;
  serviceDueKm: number | null;
  openDefects: number;
}
export interface VehicleMaintenanceResponse {
  generatedAt: string;
  vehicles: VehicleMaintenanceVehicle[];
  openDefects: Array<{
    id: string;
    vehicleId: string | null;
    fleetNumber: string | null;
    plateNumber: string | null;
    severity: IncidentSeverity;
    status: IncidentStatus;
    description: string;
    createdAt: string;
  }>;
  recentChecks: VehicleCheckSummary[];
  recentServices: VehicleServiceRecordSummary[];
}
export interface RouteSummary { id: string; saccoId: string; name: string; origin: string; destination: string; active: boolean; stages?: Stage[]; }
export interface TripSummary { id: string; saccoId: string; routeId: string; vehicleId: string; driverId: string; status: TripStatus; scheduledAt: string; startedAt: string | null; completedAt: string | null; }
export interface TripCancellationSummary { expiredHolds: number; refundsRequested: number; refundAmountMinor: number; currency: string | null; boardedBookingsNeedingFollowUp: number; passengersNotified: number; }
export interface TripCancellationResult extends TripSummary { cancellation: TripCancellationSummary; }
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

export interface WalkInSaleResult {
  booking: BookingSummary;
  boardingPass: { token: string; status: BoardingPassStatus } | null;
  idempotent: boolean;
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
    route: { id: string; name: string; origin: string; destination: string; stages: { id: string; name: string; sequence: number }[] };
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
  fromStageId: string | null;
  toStageId: string | null;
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
  route: {
    id: string;
    name: string;
    origin: string;
    destination: string;
    stages: { id: string; name: string; sequence: number; latitude: number | null; longitude: number | null }[];
  };
  vehicle: { plateNumber: string; fleetNumber: string; capacity: number };
  driver: { name: string; phone: string };
  summary: { totalPassengers: number; totalSeatsBooked: number; totalBoardedSeats: number; capacity: number; totalCollectedMinor: number | null; currency: string | null };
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

export type MpesaShortCodeType = "PAYBILL" | "TILL";
export type SaccoMpesaState = "ACTIVE" | "DISABLED" | "UNCONFIGURED";

export interface MpesaCallbackUrls {
  stkCallback: string;
  c2bValidation: string;
  c2bConfirmation: string;
  b2cResult: string;
  b2cTimeout: string;
}

export interface SaccoMpesaSummary {
  configured: boolean;
  source: "tenant" | "platform" | "none";
  state: SaccoMpesaState;
  environment: "sandbox" | "production";
  shortCode: string | null;
  shortCodeType: MpesaShortCodeType | null;
  hasPasskey: boolean;
  hasPayoutCredentials: boolean;
  verifiedAt: string | null;
  verificationError: string | null;
  urls: MpesaCallbackUrls | null;
  platformFallbackAllowed: boolean;
}

export interface SaccoMpesaSaveResult {
  summary: SaccoMpesaSummary;
  callbackToken: string | null;
}

export interface SaccoMpesaRotateResult {
  summary: SaccoMpesaSummary;
  callbackToken: string;
}

export interface ReconciliationDay {
  date: string;
  verifiedMinor: number;
  verifiedCount: number;
  pendingMinor: number;
  pendingCount: number;
  failedCount: number;
  refundedMinor: number;
  payoutsPaidMinor: number;
  payoutsPendingMinor: number;
}

export interface ReconciliationOpenEvent {
  id: string;
  provider: string;
  eventType: string;
  paymentId: string | null;
  receivedAt: string;
  reference: string | number | null;
  amountMinor: string | number | null;
  amountKes: string | number | null;
  resultCode: string | number | null;
  reason: string | number | null;
}

export interface ReconciliationPendingPayout {
  id: string;
  accountType: LedgerAccountType;
  amountMinor: number;
  currency: string;
  status: Extract<PayoutStatus, "PENDING" | "RECONCILIATION_REQUIRED">;
  approvalRequired: boolean;
  requestedAt: string;
}

export interface SaccoReconciliationReport {
  generatedAt: string;
  timeZone: "Africa/Nairobi";
  range: { from: string; to: string; days: number };
  totals: {
    verifiedMinor: number;
    verifiedCount: number;
    pendingMinor: number;
    pendingCount: number;
    failedCount: number;
    refundedMinor: number;
    cashMinor: number;
    payoutsPaidMinor: number;
    payoutsPendingMinor: number;
    payoutsPendingCount: number;
    currency: string;
    saccoShareMinor: number;
    platformFeeMinor: number;
    ownerPayoutAccruedMinor: number;
    driverAllowanceAccruedMinor: number;
  };
  days: ReconciliationDay[];
  reconciliation: {
    openEvents: ReconciliationOpenEvent[];
    pendingPayouts: ReconciliationPendingPayout[];
  };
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
  approvalRequired: boolean;
  approvedById: string | null;
  approvedAt: string | null;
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

export type StaffRole = "SACCO_ADMIN" | "DISPATCHER" | "CONDUCTOR" | "TURNBOY" | "INSPECTOR" | "RELIEF_DRIVER" | "DRIVER";

export interface StaffMemberRow {
  userId: string;
  displayName: string;
  phone: string;
  role: UserRole;
  membershipStatus: MembershipStatus;
  joinedAt: string;
  isSelf: boolean;
  driver: {
    id: string;
    licenseNo: string;
    verifiedAt: string | null;
    assignedVehicles: Array<{ id: string; fleetNumber: string; plateNumber: string }>;
  } | null;
}

export interface StaffListResponse {
  generatedAt: string;
  total: number;
  members: StaffMemberRow[];
}

export interface StaffInviteSummary {
  id: string;
  role: StaffRole;
  displayName: string;
  phoneMasked: string;
  licenseNo: string | null;
  createdAt: string;
  expiresAt: string;
  invitedByName: string | null;
}

export interface StaffInviteCreated extends StaffInviteSummary {
  token: string;
  /** True when the invite SMS was durably queued for delivery. */
  smsQueued: boolean;
  /** Present only in the authenticated invite-creation response when SMS was not queued. */
  invitationUrl?: string;
}

export interface StaffInviteListResponse {
  generatedAt: string;
  total: number;
  invites: StaffInviteSummary[];
}

export interface StaffInvitePreview {
  saccoName: string;
  role: StaffRole;
  displayName: string;
  phoneMasked: string;
  expiresAt: string;
}

export interface StaffInviteAcceptResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: UserSummary;
  saccoId: string;
}

export interface CreateSaccoResult {
  sacco: SaccoSummary;
  invite: StaffInviteCreated;
}

export interface AdminAccessRequestSummary {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  saccoName: string;
  saccoRegistration: string;
  status: "PENDING" | "APPROVED" | "REJECTED" | "ACTIVATED";
  reviewMessage: string | null;
  inviteExpiresAt: string | null;
  createdAt: string;
}

export interface AdminAccessActivationResult {
  status: "APPROVED";
  inviteExpiresAt: string;
  activationCode: string;
}

export interface AdminPasswordResetLinkResult {
  resetUrl: string;
  expiresAt: string;
}

export interface AdminAccessRequestResult {
  requestCode: string;
  status: "PENDING";
  message: string;
}

export interface AdminAccessStatus {
  status: "PENDING" | "APPROVED" | "REJECTED" | "ACTIVATED";
  saccoName: string;
  message: string | null;
}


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

export type MfaType = "TOTP";
export type MfaScope = "finance.disburse" | "payments.integration.probe" | "payments.credentials.manage" | "staff.manage" | "platform.provision" | "billing.subscribe";

export interface MfaRecoveryCodeSummary {
  remaining: number;
  total: number;
}

export interface MfaStatus {
  enrolled: boolean;
  verified: boolean;
  types: MfaType[];
  recoveryCodes: MfaRecoveryCodeSummary;
}

export interface MfaEnrollment {
  secret: string;
  otpauthUri: string;
}

export interface MfaEnrollmentResult {
  enrolled: boolean;
  verified: boolean;
  recoveryCodes: string[];
}

export interface MfaRecoveryCodesResult {
  recoveryCodes: string[];
}

export interface MfaChallengeResult {
  scope: MfaScope;
  expiresAt: string;
}

export interface PassengerDataExportBooking {
  reference: string;
  status: BookingStatus;
  source: "ONLINE_APP" | "WALK_IN_CASH" | "STAGE_DESK";
  seats: number;
  fareAmountMinor: number | null;
  currency: string;
  createdAt: string;
  confirmedAt: string | null;
  cancelledAt: string | null;
  trip: {
    scheduledAt: string;
    status: string;
    route: string;
    origin: string;
    destination: string;
    sacco: string;
    vehiclePlate: string;
  };
  seatsAssigned: Array<{ seatNumber: number; boardedAt: string | null }>;
  boardingPass: { status: BoardingPassStatus; issuedAt: string; usedAt: string | null } | null;
  payments: Array<{
    provider: string;
    reference: string | null;
    amountMinor: number;
    currency: string;
    status: PaymentStatus;
    createdAt: string;
    verifiedAt: string | null;
    refundedAt: string | null;
  }>;
  refunds: Array<{
    status: RefundStatus;
    amountMinor: number;
    currency: string;
    policy: string;
    reason: string | null;
    requestedAt: string;
    reviewedAt: string | null;
    paidAt: string | null;
  }>;
  rating: { stars: number; comment: string | null; createdAt: string } | null;
}

export interface PassengerDataExport {
  generatedAt: string;
  subject: { id: string; displayName: string; phone?: string; role: UserRole; createdAt: string };
  bookings: PassengerDataExportBooking[];
  ratings: Array<{ stars: number; comment: string | null; createdAt: string; route: string; tripScheduledAt: string }>;
  incidents: Array<{
    category: string;
    severity: IncidentSeverity;
    status: IncidentStatus;
    description: string;
    latitude: number | null;
    longitude: number | null;
    resolution: string | null;
    createdAt: string;
    resolvedAt: string | null;
  }>;
  sessions: Array<{ createdAt: string; expiresAt: string; revokedAt: string | null }>;
  retentionNotice: string;
}

export interface AccountErasureResult {
  erasedAt: string;
  retainedBookings: number;
  retainedPayments: number;
  message: string;
}

export interface ApiError { code: string; message: string; }export interface ApiEnvelope<T> { data: T; requestId?: string; }
export interface ApiErrorEnvelope { error: ApiError; }

export interface AssistantStatus {
  enabled: boolean;
  dailyMessages: number;
  actionTtlMinutes: number;
}

export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export type AssistantRisk = "read" | "write" | "confirm";

export interface PendingAction {
  id: string;
  tool: string;
  risk: AssistantRisk;
  scope: MfaScope | null;
  summary: string;
  expiresAt: string;
}

export interface AssistantHistory {
  messages: AssistantMessage[];
  actions: PendingAction[];
}

export interface AssistantReply {
  messages: AssistantMessage[];
  actions: PendingAction[];
}

export interface AssistantActionOutcome {
  id: string;
  status: "CONFIRMED" | "CANCELLED";
  summary?: string;
}
