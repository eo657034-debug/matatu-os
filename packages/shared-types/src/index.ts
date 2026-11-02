export type UserRole = "CREATOR" | "SACCO_ADMIN" | "DISPATCHER" | "CONDUCTOR" | "DRIVER" | "PASSENGER";
export type VehicleClass = "FOURTEEN_SEATER" | "MINIBUS" | "BUS" | "SHUTTLE";
export type TripStatus = "SCHEDULED" | "BOARDING" | "IN_TRANSIT" | "COMPLETED" | "CANCELLED";
export type BookingStatus = "HELD" | "CONFIRMED" | "CANCELLED" | "EXPIRED";
export type BookingSource = "ONLINE_APP" | "WALK_IN_CASH" | "STAGE_DESK";
export type PaymentStatus = "PENDING" | "VERIFIED" | "FAILED" | "REFUNDED";

export interface UserSummary { id: string; displayName: string; role: UserRole; phone?: string; }
export interface SaccoSummary { id: string; name: string; registration: string; active: boolean; createdAt: string; }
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
}
export interface PassengerManifestItem {
  bookingReference: string;
  passengerName: string;
  passengerPhone: string;
  seats: number;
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
  summary: { totalPassengers: number; totalSeatsBooked: number; capacity: number; totalCollectedMinor: number; currency: string | null };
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
}

export interface PublicTripTrackingItem {
  tripId: string;
  status: TripStatus;
  route: { name: string; origin: string; destination: string };
  vehicle: { fleetNumber: string; plateNumber: string };
  location: { latitude: number; longitude: number; recordedAt: string } | null;
  isFresh: boolean;
}

export interface PaymentSummary { id: string; bookingId: string; provider: string; status: PaymentStatus; amountMinor: number; currency: string; checkoutRequestId?: string | null; }

export interface ApiError { code: string; message: string; }
export interface ApiEnvelope<T> { data: T; requestId?: string; }
export interface ApiErrorEnvelope { error: ApiError; }
