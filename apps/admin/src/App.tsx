import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ApiClientError, MatatuApiClient } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { BoardingVerification, DailyOperationsRow, DriverAdminRow, FinancialLedgerEntry, FinancialLedgerSummary, FleetRadarItem, IncidentReportSummary, NotificationItem, OperationsAlert, OperationsAlertsResponse, OperationsAnalytics, OperationsExportDataset, PayoutSummary, PassengerSummary, PaymentTransactionRow, PaymentTotals, RatingsResponse, RefundQueueItem, RoutePerformanceRow, RouteSummary, SaccoFeature, SaccoPlan, SaccoSummary, TripManifest, TripProgress, TripSummary, UserSummary, VehicleSummary } from "@matatu/shared-types";
import { FEATURE_LABELS, planHasFeature } from "@matatu/shared-types";

const PREMIUM_SECTIONS: Record<string, SaccoFeature> = {
  intelligence: "analytics_exports",
  reports: "analytics_exports",
  radar: "fleet_map_tracking",
  finance: "finance_ledger_payouts",
  payments: "finance_ledger_payouts",
  incidents: "incidents_crm",
  drivers: "incidents_crm",
  passengers: "incidents_crm"
};

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
type ResourceState = { sacco: SaccoSummary | null; vehicles: VehicleSummary[]; routes: RouteSummary[]; trips: TripSummary[] };
const empty: ResourceState = { sacco: null, vehicles: [], routes: [], trips: [] };
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
const navigationItems = [
  { id: "overview", label: "Dashboard" },
  { id: "intelligence", label: "Operations intelligence" },
  { id: "radar", label: "Live tracking" },
  { id: "fleet", label: "Drivers & fleet" },
  { id: "drivers", label: "Drivers" },
  { id: "passengers", label: "Passengers" },
  { id: "routes", label: "Routes & fares" },
  { id: "trips", label: "Trips & schedules" },
  { id: "payments", label: "M-Pesa payments" },
  { id: "finance", label: "Financial ledger" },
  { id: "refunds", label: "Refund review" },
  { id: "incidents", label: "Incidents" },
  { id: "notifications", label: "Notifications" },
  { id: "ratings", label: "Driver ratings" },
  { id: "reports", label: "Reports" },
  { id: "support", label: "Settings & help" }
];

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [user, setUser] = useState<UserSummary | null>(null);
  const [resources, setResources] = useState(empty);
  const [saccoId, setSaccoId] = useState(import.meta.env.VITE_SACCO_ID ?? "");
  const [phone, setPhone] = useState(""); const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
  const [workspaceLoaded, setWorkspaceLoaded] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [success, setSuccess] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState("overview");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [vehicleDraft, setVehicleDraft] = useState({ fleetNumber: "", plateNumber: "", capacity: "14", vehicleClass: "FOURTEEN_SEATER", modelName: "" });
  const [routeDraft, setRouteDraft] = useState({ name: "", origin: "", destination: "" });
  const [stageDraft, setStageDraft] = useState({ routeId: "", name: "", sequence: "1" });
  const [fareDraft, setFareDraft] = useState({ routeId: "", fromStageId: "", toStageId: "", amount: "" });
  const [tripDraft, setTripDraft] = useState({ routeId: "", vehicleId: "", driverId: "", scheduledAt: "" });
  const [selectedManifest, setSelectedManifest] = useState<TripManifest | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [boardingCode, setBoardingCode] = useState("");
  const [boardingSeats, setBoardingSeats] = useState("");
  const [boardingResult, setBoardingResult] = useState<BoardingVerification | null>(null);
  const [boardingError, setBoardingError] = useState<string | null>(null);
  const [boardingBusy, setBoardingBusy] = useState(false);
  const [ledgerSummary, setLedgerSummary] = useState<FinancialLedgerSummary | null>(null);
  const [ledgerEntries, setLedgerEntries] = useState<FinancialLedgerEntry[]>([]);
  const [payoutsList, setPayoutsList] = useState<PayoutSummary[]>([]);
  const [reconcilingPayoutId, setReconcilingPayoutId] = useState<string | null>(null);
  const [incidentsList, setIncidentsList] = useState<IncidentReportSummary[]>([]);
  const [incidentUpdate, setIncidentUpdate] = useState<{ item: IncidentReportSummary; status: "INVESTIGATING" | "RESOLVED" | "DISMISSED"; resolution: string } | null>(null);
  const [refundQueue, setRefundQueue] = useState<RefundQueueItem[]>([]);
  const [refundReview, setRefundReview] = useState<{ item: RefundQueueItem; status: "APPROVED" | "REJECTED" | "PAID"; note: string } | null>(null);
  const [incidentDraft, setIncidentDraft] = useState({ category: "BREAKDOWN", severity: "MEDIUM", description: "", vehicleId: "" });
  const [fleetRadar, setFleetRadar] = useState<FleetRadarItem[]>([]);
  const [workspaceWarnings, setWorkspaceWarnings] = useState<string[]>([]);
  const [radarError, setRadarError] = useState<string | null>(null);
  const [radarUpdatedAt, setRadarUpdatedAt] = useState<string | null>(null);
  const [disburseDraft, setDisburseDraft] = useState({ phone: "", amount: "", remarks: "Owner daily earnings", accountType: "VEHICLE_OWNER_PAYOUT" as const });
  const [operationsAlerts, setOperationsAlerts] = useState<OperationsAlertsResponse | null>(null);
  const [analytics, setAnalytics] = useState<OperationsAnalytics | null>(null);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [passengersList, setPassengersList] = useState<PassengerSummary[]>([]);
  const [driversList, setDriversList] = useState<DriverAdminRow[]>([]);
  const [paymentRows, setPaymentRows] = useState<PaymentTransactionRow[]>([]);
  const [paymentTotals, setPaymentTotals] = useState<PaymentTotals | null>(null);
  const [notificationsList, setNotificationsList] = useState<NotificationItem[]>([]);
  const [ratingsData, setRatingsData] = useState<RatingsResponse | null>(null);
  const [directoryQuery, setDirectoryQuery] = useState("");
  const [exportingDataset, setExportingDataset] = useState<OperationsExportDataset | null>(null);
  const [plan, setPlan] = useState<SaccoPlan | null>(null);
  const mapItems: LiveTripMapItem[] = fleetRadar.map(item => ({
    tripId: item.tripId,
    status: item.status,
    route: item.route,
    vehicle: item.vehicle,
    location: item.location ? { latitude: item.location.latitude, longitude: item.location.longitude, recordedAt: item.location.recordedAt } : null,
    isFresh: item.isFresh
  }));

  useEffect(() => {
    document.documentElement.dataset.depthMode = depthMode;
    localStorage.setItem("matatu-os-depth-mode", depthMode);
  }, [depthMode]);

  function resolveSaccoId(profile: UserSummary & { memberships?: Array<{ saccoId: string; status: string }> }) {
    const memberships = profile.memberships ?? [];
    return import.meta.env.VITE_SACCO_ID ?? memberships.find(m => m.status === "ACTIVE")?.saccoId ?? memberships[0]?.saccoId ?? "";
  }

  useEffect(() => { const token = sessionStorage.getItem("matatu_admin_token"); if (!token) return; api.setToken(token); void api.me().then(profile => { if (!["SACCO_ADMIN", "DISPATCHER"].includes(profile.role)) { signOut(); setError("Use a SACCO admin or dispatcher account to access this app."); return; } setUser(profile); const id = resolveSaccoId(profile); if (id) { setSaccoId(id); void loadWorkspace(id, profile.role); } }).catch(() => signOut()); }, []);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchInput.current?.focus();
      }
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  useEffect(() => {
    if (!user || !workspaceLoaded || !saccoId) return;
    if (!planHasFeature(plan ?? "BASIC", "fleet_map_tracking")) return;
    let active = true;
    const refreshRadar = async () => {
      try {
        const latest = await api.fleetRadar(saccoId);
        if (!active) return;
        setFleetRadar(latest);
        setRadarUpdatedAt(new Date().toISOString());
        setRadarError(null);
      } catch (cause) {
        if (active) setRadarError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to refresh fleet GPS data");
      }
    };
    const interval = window.setInterval(() => void refreshRadar(), 30_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [user, workspaceLoaded, saccoId, plan]);
  useEffect(() => {
    if (!user || !workspaceLoaded || !saccoId) return;
    let active = true;
    const refreshAlerts = async () => {
      try {
        const latest = await api.operationsAlerts(saccoId);
        if (active) setOperationsAlerts(latest);
      } catch {
        // The radar poll already surfaces connectivity problems; keep the last alert snapshot.
      }
    };
    const interval = window.setInterval(() => void refreshAlerts(), 30_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [user, workspaceLoaded, saccoId]);
  async function loadWorkspace(id: string, role?: UserSummary["role"]) {
    const workspaceId = id.trim();
    if (!workspaceId) { setError("Enter a SACCO ID to load its workspace."); setResources(empty); setWorkspaceLoaded(false); setPlan(null); setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setRefundQueue([]); setRefundReview(null); setIncidentUpdate(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setOperationsAlerts(null); setAnalytics(null); setAnalyticsError(null); setPassengersList([]); setDriversList([]); setPaymentRows([]); setPaymentTotals(null); setNotificationsList([]); setRatingsData(null); return; }
    setLoading(true); setError(null); setSuccess(null); setResources(empty); setWorkspaceLoaded(false);
    setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setRefundQueue([]); setRefundReview(null); setIncidentUpdate(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setOperationsAlerts(null); setAnalytics(null); setAnalyticsError(null); setPassengersList([]); setDriversList([]); setPaymentRows([]); setPaymentTotals(null); setNotificationsList([]); setRatingsData(null);
    try {
      const [sacco, vehicles, routes, trips] = await Promise.all([
        api.sacco(workspaceId), api.vehicles(workspaceId), api.routes(workspaceId), api.trips(workspaceId)
      ]);
      const plan: SaccoPlan = sacco.plan;
      const canViewFinance = (role ?? user?.role) === "SACCO_ADMIN";
      // Premium groups skip their API calls entirely when the tenant's plan lacks the feature, so a
      // BASIC workspace never fires gated endpoints (the backend would 403 anyway) and shows locks.
      const entLedger = canViewFinance && planHasFeature(plan, "finance_ledger_payouts");
      const entPayments = planHasFeature(plan, "finance_ledger_payouts");
      const entAnalytics = canViewFinance && planHasFeature(plan, "analytics_exports");
      const entCrm = planHasFeature(plan, "incidents_crm");
      const entRadar = planHasFeature(plan, "fleet_map_tracking");
      const [ledgerResult, payoutsResult, refundsResult, incidentsResult, radarResult, alertsResult, analyticsResult, passengersResult, driversResult, paymentsResult, notificationsResult, ratingsResult] = await Promise.allSettled([
        entLedger ? api.financialLedger(workspaceId) : Promise.resolve(null),
        entLedger ? api.payouts(workspaceId) : Promise.resolve([] as PayoutSummary[]),
        canViewFinance ? api.refundQueue(workspaceId) : Promise.resolve([] as RefundQueueItem[]),
        entCrm ? api.incidents(workspaceId) : Promise.resolve([] as IncidentReportSummary[]),
        entRadar ? api.fleetRadar(workspaceId) : Promise.resolve([] as FleetRadarItem[]),
        api.operationsAlerts(workspaceId),
        entAnalytics ? api.operationsAnalytics(workspaceId) : Promise.resolve(null),
        entCrm ? api.passengers(workspaceId) : Promise.resolve({ passengers: [] } as unknown as Awaited<ReturnType<typeof api.passengers>>),
        entCrm ? api.drivers(workspaceId) : Promise.resolve({ drivers: [] } as unknown as Awaited<ReturnType<typeof api.drivers>>),
        entPayments ? api.paymentTransactions(workspaceId) : Promise.resolve({ transactions: [], totals: null } as unknown as Awaited<ReturnType<typeof api.paymentTransactions>>),
        api.notifications(workspaceId),
        api.ratings(workspaceId)
      ]);
      setPlan(plan);
      setResources({ sacco, vehicles, routes, trips });
      const warnings: string[] = [];
      if (ledgerResult.status === "fulfilled" && ledgerResult.value) {
        setLedgerSummary(ledgerResult.value.summary);
        setLedgerEntries(ledgerResult.value.entries);
      } else if (ledgerResult.status === "rejected") {
        warnings.push(`Financial ledger: ${ledgerResult.reason instanceof Error ? ledgerResult.reason.message : "Unable to load financial records"}`);
      }
      if (payoutsResult.status === "fulfilled") setPayoutsList(payoutsResult.value);
      else warnings.push(`Payouts: ${payoutsResult.reason instanceof Error ? payoutsResult.reason.message : "Unable to load payout records"}`);
      if (refundsResult.status === "fulfilled") setRefundQueue(refundsResult.value);
      else warnings.push(`Refunds: ${refundsResult.reason instanceof Error ? refundsResult.reason.message : "Unable to load refund requests"}`);
      if (incidentsResult.status === "fulfilled") setIncidentsList(incidentsResult.value);
      else warnings.push(`Incidents: ${incidentsResult.reason instanceof Error ? incidentsResult.reason.message : "Unable to load incident records"}`);
      if (radarResult.status === "fulfilled") {
        setFleetRadar(radarResult.value);
        setRadarUpdatedAt(new Date().toISOString());
      } else setRadarError(radarResult.reason instanceof Error ? radarResult.reason.message : "Unable to load fleet GPS data");
      if (alertsResult.status === "fulfilled") setOperationsAlerts(alertsResult.value);
      else warnings.push(`Operations alerts: ${alertsResult.reason instanceof Error ? alertsResult.reason.message : "Unable to load operational alerts"}`);
      if (analyticsResult.status === "fulfilled" && analyticsResult.value) setAnalytics(analyticsResult.value);
      else if (analyticsResult.status === "rejected") setAnalyticsError(analyticsResult.reason instanceof Error ? analyticsResult.reason.message : "Unable to load operations analytics");
      if (passengersResult.status === "fulfilled") setPassengersList(passengersResult.value.passengers);
      else warnings.push(`Passengers: ${passengersResult.reason instanceof Error ? passengersResult.reason.message : "Unable to load passenger records"}`);
      if (driversResult.status === "fulfilled") setDriversList(driversResult.value.drivers);
      else warnings.push(`Drivers: ${driversResult.reason instanceof Error ? driversResult.reason.message : "Unable to load driver records"}`);
      if (paymentsResult.status === "fulfilled") { setPaymentRows(paymentsResult.value.transactions); setPaymentTotals(paymentsResult.value.totals); }
      else warnings.push(`Payments: ${paymentsResult.reason instanceof Error ? paymentsResult.reason.message : "Unable to load payment records"}`);
      if (notificationsResult.status === "fulfilled") setNotificationsList(notificationsResult.value.items);
      else warnings.push(`Notifications: ${notificationsResult.reason instanceof Error ? notificationsResult.reason.message : "Unable to load notifications"}`);
      if (ratingsResult.status === "fulfilled") setRatingsData(ratingsResult.value);
      else warnings.push(`Driver ratings: ${ratingsResult.reason instanceof Error ? ratingsResult.reason.message : "Unable to load driver ratings"}`);
      setWorkspaceWarnings(warnings);
      setSaccoId(workspaceId);
      setWorkspaceLoaded(true);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to load SACCO workspace");
    } finally {
      setLoading(false);
    }
  }
  async function login(event: React.FormEvent) { event.preventDefault(); setLoading(true); setError(null); try { const result = await api.login(phone, password); if (!["SACCO_ADMIN", "DISPATCHER"].includes(result.user.role)) throw new Error("Use a SACCO admin or dispatcher account to access this app."); api.setToken(result.accessToken); const profile = await api.me(); const id = resolveSaccoId(profile); if (!id) throw new Error("No active SACCO membership is assigned to this admin."); sessionStorage.setItem("matatu_admin_token", result.accessToken); setSaccoId(id); setUser(profile); await loadWorkspace(id, profile.role); } catch (cause) { api.setToken(undefined); sessionStorage.removeItem("matatu_admin_token"); setUser(null); setError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to sign in"); } finally { setLoading(false); } }
  function signOut() { sessionStorage.removeItem("matatu_admin_token"); api.setToken(undefined); setUser(null); setResources(empty); setWorkspaceLoaded(false); setPlan(null); setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setReconcilingPayoutId(null); setRefundQueue([]); setRefundReview(null); setIncidentUpdate(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setOperationsAlerts(null); setAnalytics(null); setAnalyticsError(null); setPassengersList([]); setDriversList([]); setPaymentRows([]); setPaymentTotals(null); setNotificationsList([]); setRatingsData(null); setError(null); setSuccess(null); }
  async function createVehicle(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try {
      const modelName = vehicleDraft.modelName.trim();
      await api.createVehicle(saccoId, {
        fleetNumber: vehicleDraft.fleetNumber,
        plateNumber: vehicleDraft.plateNumber,
        capacity: Number(vehicleDraft.capacity),
        vehicleClass: vehicleDraft.vehicleClass as any,
        ...(modelName ? { modelName } : {})
      });
      setVehicleDraft({ fleetNumber: "", plateNumber: "", capacity: "14", vehicleClass: "FOURTEEN_SEATER", modelName: "" });
      await loadWorkspace(saccoId); setSuccess("Vehicle registered.");
    }
    catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to register vehicle"); }
    finally { setLoading(false); }
  }
  async function createRoute(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try { await api.createRoute(saccoId, routeDraft); setRouteDraft({ name: "", origin: "", destination: "" }); await loadWorkspace(saccoId); setSuccess("Route created."); }
    catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to create route"); }
    finally { setLoading(false); }
  }
  async function addStage(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try { await api.addRouteStage(saccoId, stageDraft.routeId, { name: stageDraft.name, sequence: Number(stageDraft.sequence) }); setStageDraft(current => ({ ...current, name: "" })); await loadWorkspace(saccoId); setSuccess("Route stage added."); }
    catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to add route stage"); }
    finally { setLoading(false); }
  }
  async function addFare(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try { await api.createFare(saccoId, fareDraft.routeId, { fromStageId: fareDraft.fromStageId, toStageId: fareDraft.toStageId, amountMinor: Math.round(Number(fareDraft.amount) * 100), currency: "KES", daysOfWeek: [0, 1, 2, 3, 4, 5, 6] }); setFareDraft(current => ({ ...current, amount: "" })); await loadWorkspace(saccoId); setSuccess("Fare rule saved."); }
    catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to create fare"); }
    finally { setLoading(false); }
  }
  async function createTrip(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try { await api.createTrip(saccoId, { ...tripDraft, scheduledAt: new Date(tripDraft.scheduledAt).toISOString() }); setTripDraft(current => ({ ...current, scheduledAt: "" })); await loadWorkspace(saccoId); setSuccess("Trip scheduled."); }
    catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to schedule trip"); }
    finally { setLoading(false); }
  }
  async function reportIncident(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try {
      await api.reportIncident(saccoId, {
        category: incidentDraft.category,
        severity: incidentDraft.severity,
        description: incidentDraft.description,
        ...(incidentDraft.vehicleId ? { vehicleId: incidentDraft.vehicleId } : {})
      });
      setIncidentDraft({ category: "BREAKDOWN", severity: "MEDIUM", description: "", vehicleId: "" });
      await loadWorkspace(saccoId);
      setSuccess("Incident reported successfully.");
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to report incident");
    } finally {
      setLoading(false);
    }
  }

  async function submitIncidentUpdate(event: React.FormEvent) {
    event.preventDefault();
    if (!incidentUpdate) return;
    setError(null); setSuccess(null); setLoading(true);
    try {
      await api.resolveIncident(saccoId, incidentUpdate.item.id, { status: incidentUpdate.status, resolution: incidentUpdate.resolution.trim() });
      setIncidentsList(await api.incidents(saccoId));
      setIncidentUpdate(null);
      setSuccess("Incident status updated.");
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to update incident");
    } finally {
      setLoading(false);
    }
  }
  async function submitRefundReview(event: React.FormEvent) {
    event.preventDefault();
    if (!refundReview) return;
    setError(null); setSuccess(null); setLoading(true);
    try {
      const note = refundReview.note.trim();
      await api.reviewRefund(saccoId, refundReview.item.tripId, refundReview.item.bookingId, refundReview.item.id, {
        status: refundReview.status,
        ...(note ? { note } : {})
      });
      setRefundQueue(await api.refundQueue(saccoId));
      if (refundReview.status === "PAID") {
        const ledger = await api.financialLedger(saccoId);
        setLedgerSummary(ledger.summary);
        setLedgerEntries(ledger.entries);
      }
      const outcome = refundReview.status === "PAID" ? "Refund marked as paid." : `Refund ${refundReview.status.toLowerCase()}.`;
      setRefundReview(null);
      setSuccess(outcome);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to update refund");
    } finally {
      setLoading(false);
    }
  }
  async function handleDisburse(event: React.FormEvent) {    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
    try {
      const res = await api.disbursePayout(saccoId, {
        phone: disburseDraft.phone,
        amountMinor: Math.round(Number(disburseDraft.amount) * 100),
        remarks: disburseDraft.remarks,
        accountType: disburseDraft.accountType,
        idempotencyKey: crypto.randomUUID()
      });
      setDisburseDraft({ phone: "", amount: "", remarks: "Owner daily earnings", accountType: "VEHICLE_OWNER_PAYOUT" });
      await loadWorkspace(saccoId);
      setSuccess(res.message);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "M-Pesa B2C payout failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleReconcilePayout(payout: PayoutSummary, resolution: "PAID" | "FAILED") {
    setError(null); setSuccess(null); setReconcilingPayoutId(payout.id);
    try {
      await api.reconcilePayout(saccoId, payout.id, {
        resolution,
        note: `Operator ${resolution === "PAID" ? "confirmed payment" : "confirmed failure"} against the M-Pesa statement`
      });
      await loadWorkspace(saccoId);
      setSuccess(`Payout marked ${resolution.toLowerCase()}.`);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to reconcile payout");
    } finally {
      setReconcilingPayoutId(null);
    }
  }

  async function viewManifest(tripId: string) {
    setManifestLoading(true); setError(null);
    setBoardingCode(""); setBoardingSeats(""); setBoardingResult(null); setBoardingError(null);
    try {
      const manifest = await api.tripManifest(saccoId, tripId);
      setSelectedManifest(manifest);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to load passenger manifest");
    } finally {
      setManifestLoading(false);
    }
  }

  function closeManifest() {
    setSelectedManifest(null); setBoardingCode(""); setBoardingSeats(""); setBoardingResult(null); setBoardingError(null);
  }

  async function verifyBoardingPass(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedManifest) return;
    setBoardingBusy(true); setBoardingError(null); setBoardingResult(null);
    try {
      const seatNumbers = boardingSeats.split(",").map(value => Number(value.trim())).filter(value => Number.isInteger(value) && value > 0);
      const result = await api.verifyBoardingPass(saccoId, selectedManifest.tripId, { token: boardingCode.trim(), ...(seatNumbers.length ? { seatNumbers } : {}) });
      setBoardingResult(result);
      setBoardingCode(""); setBoardingSeats("");
      setSelectedManifest(await api.tripManifest(saccoId, selectedManifest.tripId));
    } catch (cause) {
      setBoardingError(cause instanceof ApiClientError ? cause.message : "Unable to verify the boarding pass");
    } finally {
      setBoardingBusy(false);
    }
  }

  async function exportOperations(dataset: OperationsExportDataset) {
    setExportingDataset(dataset); setError(null); setSuccess(null);
    try {
      const csv = await api.operationsCsv(saccoId, dataset);
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `matatu-${dataset}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setSuccess(`Exported the ${dataset} report.`);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to export report");
    } finally {
      setExportingDataset(null);
    }
  }

  const selectedFareRoute = resources.routes.find(route => route.id === fareDraft.routeId);
  const selectedTripVehicle = resources.vehicles.find(vehicle => vehicle.id === tripDraft.vehicleId);
  const assignedDrivers = selectedTripVehicle?.assignments ?? [];
  const query = searchTerm.trim().toLowerCase();
  const visibleVehicles = resources.vehicles.filter(vehicle => `${vehicle.fleetNumber} ${vehicle.plateNumber} ${vehicle.assignments?.map(assignment => assignment.driver.user.displayName).join(" ") ?? ""}`.toLowerCase().includes(query));
  const visibleRoutes = resources.routes.filter(route => `${route.name} ${route.origin} ${route.destination} ${route.stages?.map(stage => stage.name).join(" ") ?? ""}`.toLowerCase().includes(query));
  const visibleTrips = resources.trips.filter(trip => {
    const route = resources.routes.find(item => item.id === trip.routeId);
    const vehicle = resources.vehicles.find(item => item.id === trip.vehicleId);
    const driver = resources.vehicles.flatMap(item => item.assignments ?? []).find(item => item.driverId === trip.driverId)?.driver.user.displayName;
    return `${trip.status} ${trip.vehicleId} ${trip.driverId} ${trip.routeId} ${route?.name ?? ""} ${vehicle?.plateNumber ?? ""} ${driver ?? ""}`.toLowerCase().includes(query);
  });
  const openIncidentCount = incidentsList.filter(incident => incident.status === "REPORTED").length;
  const alertBadgeCount = (operationsAlerts?.counts.critical ?? 0) + (operationsAlerts?.counts.warning ?? 0);
  const topAlerts = operationsAlerts?.alerts.slice(0, 6) ?? [];
  const directoryQuery2 = directoryQuery.trim().toLowerCase();
  const visiblePassengers = passengersList.filter(p => `${p.displayName} ${p.phone}`.toLowerCase().includes(directoryQuery2));
  const visibleDrivers = driversList.filter(d => `${d.displayName} ${d.phone} ${d.licenseNo} ${d.assignedVehicles.map(v => v.plateNumber).join(" ")}`.toLowerCase().includes(directoryQuery2));
  const visiblePayments = paymentRows.filter(p => `${p.bookingReference} ${p.passengerName} ${p.phone ?? ""} ${p.status} ${p.routeName} ${p.providerRef ?? ""}`.toLowerCase().includes(directoryQuery2));
  const attentionNotifications = notificationsList.filter(n => n.severity === "CRITICAL" || n.severity === "WARNING");
  const isPlanKnown = plan !== null;
  const currentPlan: SaccoPlan = plan ?? "BASIC";
  const lockedPremiumFeatures = (Object.values(PREMIUM_SECTIONS) as SaccoFeature[])
    .filter((feature, index, all) => all.indexOf(feature) === index && !planHasFeature(currentPlan, feature));
  const navIsLocked = (id: string): boolean => { const feature = PREMIUM_SECTIONS[id]; if (!feature || !isPlanKnown) return false; return !planHasFeature(currentPlan, feature); };
  if (!user) return <main className="auth"><form className="login" onSubmit={login}><div className="mark">M</div><span className="kicker">SACCO ADMIN CONSOLE</span><h1>Run every trip with confidence.</h1><p>Fleet, routes and operations in one tenant-secured workspace.</p><label>Phone<input value={phone} onChange={e => setPhone(e.target.value)} required /></label><label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>{error && <b className="error">{error}</b>}<button disabled={loading}>{loading ? "Signing in…" : "Sign in"}</button></form></main>;
  const liveTrips = resources.trips.filter(t => ["BOARDING", "IN_TRANSIT"].includes(t.status)).length;
  return <div className="shell">
    <aside className={mobileNavOpen ? "sidebar open" : "sidebar"}>
      <div className="brand"><span className="mark mini">M</span><strong>{resources.sacco?.name ?? "SACCO OS"}</strong>{isPlanKnown && <span className={`pill plan ${currentPlan.toLowerCase()}`}>{currentPlan}</span>}</div>
      <button className="nav-toggle" aria-expanded={mobileNavOpen} aria-controls="admin-navigation" onClick={() => setMobileNavOpen(open => !open)}>Menu</button>
      <span className="kicker side">OPERATIONS</span>
      <nav id="admin-navigation" aria-label="Main navigation">
        {navigationItems.filter(({ id }) => ((id !== "finance" && id !== "refunds") || user.role === "SACCO_ADMIN") && !navIsLocked(id)).map(({ id, label }) => <a key={id} href={`#${id}`} className={activeSection === id ? "selected" : ""} aria-current={activeSection === id ? "location" : undefined} onClick={() => { setActiveSection(id); setMobileNavOpen(false); }}>{label}</a>)}
      </nav>
      <footer><small>{user.displayName}</small><small>{user.role.replace("_", " ")}</small><button className="link" onClick={signOut}>Sign out</button></footer>
    </aside>
    <main className="main">
      <header className="topbar">
        <div className="page-title"><span className="kicker">SACCO WORKSPACE</span><h1>{resources.sacco?.name ?? "Select your SACCO"}</h1><p>Operations overview · {new Date().toLocaleDateString("en-KE", { dateStyle: "long" })}</p></div>
        <div className="topbar-tools">
          <label className="workspace-field"><span className="sr-only">SACCO ID</span><input aria-label="SACCO ID" placeholder="SACCO ID" value={saccoId} onChange={event => setSaccoId(event.target.value)} /></label>
          <label className="global-search"><span aria-hidden="true">⌕</span><input ref={searchInput} aria-label="Search vehicles, routes, and trips" placeholder="Search operations…" value={searchTerm} onChange={event => setSearchTerm(event.target.value)} /><kbd>Ctrl K</kbd></label>
          <div className="notification-wrap"><button className="icon-button" aria-label={`Open notifications (${alertBadgeCount} needing action)`} aria-expanded={notificationsOpen} onClick={() => setNotificationsOpen(open => !open)}>♧ {alertBadgeCount > 0 ? `(${alertBadgeCount})` : ""}</button>{notificationsOpen && <div className="notification-popover" role="status"><strong>Operational alerts needing attention ({alertBadgeCount})</strong>{topAlerts.length ? <ul>{topAlerts.map(alert => <li key={alert.id}><small className={`alert-severity ${alert.severity.toLowerCase()}`}>{alert.severity}</small><br /><strong>{alert.title}</strong><br />{alert.detail}<br /><a href={`#${alert.actionTarget}`} onClick={() => setNotificationsOpen(false)}>{alert.actionLabel}</a></li>)}</ul> : <p>No operational alerts right now.</p>}<small>Open incidents: {openIncidentCount}</small></div>}</div>
          <div className="profile-chip"><span className="avatar">{user.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{user.displayName}</strong><small>{user.role.replace("_", " ")}</small></div></div>
          <button className="refresh-button" onClick={() => void loadWorkspace(saccoId)} disabled={!saccoId.trim() || loading}>{loading ? "Loading…" : "Load workspace"}</button>
        </div>
      </header>
      {error && <div className="notice error" role="alert">{error}</div>}
      {success && <div className="notice success" role="status">{success}</div>}
      {workspaceWarnings.map(warning => <div className="notice error" role="alert" key={warning}>{warning}</div>)}
      {query && <section className="card search-results" aria-label="Search results">
        <div className="card-head"><div><span className="kicker">GLOBAL SEARCH</span><h2>Matches for “{searchTerm.trim()}”</h2></div></div>
        <div className="search-result-grid">
          <div><strong>Vehicles · {visibleVehicles.length}</strong>{visibleVehicles.slice(0, 5).map(vehicle => <a href="#fleet" key={vehicle.id}>{vehicle.fleetNumber} · {vehicle.plateNumber}</a>)}</div>
          <div><strong>Routes · {visibleRoutes.length}</strong>{visibleRoutes.slice(0, 5).map(route => <a href="#routes" key={route.id}>{route.name} · {route.origin} to {route.destination}</a>)}</div>
          <div><strong>Trips · {visibleTrips.length}</strong>{visibleTrips.slice(0, 5).map(trip => <a href="#trip-roster" key={trip.id}>{trip.status.replace("_", " ")} · {new Date(trip.scheduledAt).toLocaleString("en-KE")}</a>)}</div>
          {visibleVehicles.length + visibleRoutes.length + visibleTrips.length === 0 && <p className="muted">No matching vehicles, routes, or trips.</p>}
        </div>
      </section>}
      {loading && !workspaceLoaded && <section className="loading-skeleton" aria-label="Loading workspace" aria-busy="true"><div className="skeleton-grid">{[1, 2, 3, 4].map(item => <div className="skeleton-card" key={item}><span /><strong /><small /></div>)}</div><div className="skeleton-panels"><div /><div /></div></section>}
      <section id="overview" className={workspaceLoaded ? "dashboard-section" : "dashboard-section loading-hidden"}><section className="stats"><Stat label="Active vehicles" value={resources.vehicles.filter(v => v.active).length} total={resources.vehicles.length} ratio={resources.vehicles.length ? resources.vehicles.filter(v => v.active).length / resources.vehicles.length : null} /><Stat label="Network routes" value={resources.routes.filter(r => r.active).length} total={resources.routes.length} ratio={resources.routes.length ? resources.routes.filter(r => r.active).length / resources.routes.length : null} /><Stat label="Live trips" value={liveTrips} total={resources.trips.length} ratio={resources.trips.length ? liveTrips / resources.trips.length : null} /><Stat label="Fleet capacity" value={resources.vehicles.reduce((sum, v) => sum + v.capacity, 0)} total={null} note="Total seats across the registered fleet" /></section><section className="columns"><article className="card"><div className="card-head"><div><span className="kicker">FLEET REGISTER</span><h2>Vehicles</h2></div><span className="count">{visibleVehicles.length}</span></div>{visibleVehicles.length ? <div className="rows">{visibleVehicles.slice(0, 8).map(v => <div className="row" key={v.id}><span className="vehicle-icon">▰</span><div><strong>{v.fleetNumber}</strong><small>{v.plateNumber} · {v.capacity} seats</small></div><i className={v.active ? "on" : "off"}>{v.active ? "Operational" : "Inactive"}</i></div>)}</div> : <Empty text={query ? "No vehicles match this search." : "No vehicles registered for this SACCO."} />}</article><article className="card"><div className="card-head"><div><span className="kicker">OPERATIONS</span><h2>Trips</h2></div><span className="count">{visibleTrips.length}</span></div>{visibleTrips.length ? <div className="rows">{visibleTrips.slice(0, 8).map(t => <div className="row" key={t.id}><span className="trip-time">{new Date(t.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><div><strong>{t.status.replace("_", " ")}</strong><small>{resources.vehicles.find(v => v.id === t.vehicleId)?.plateNumber ?? `Vehicle ${t.vehicleId.slice(0, 8)}`} · {resources.vehicles.flatMap(v => v.assignments ?? []).find(a => a.driverId === t.driverId)?.driver.user.displayName ?? "Unassigned driver"}</small></div><i className={t.status === "IN_TRANSIT" ? "on" : "neutral"}>{t.status === "IN_TRANSIT" ? "In progress" : "Scheduled"}</i></div>)}</div> : <Empty text={query ? "No trips match this search." : "No trips scheduled for this workspace."} />}</article></section>{isPlanKnown && <section className="card plan-summary" aria-label="Subscription plan"><div className="card-head"><div><span className="kicker">SUBSCRIPTION</span><h2>{currentPlan === "PREMIUM" ? "Premium plan" : "Basic plan"}</h2></div><span className={`pill plan ${currentPlan.toLowerCase()}`}>{currentPlan}</span></div>{lockedPremiumFeatures.length ? <><p className="muted">Your workspace is on the Basic plan. Daily operations — fleet, routes, trips, dispatch, M-Pesa collections and safety reports — stay fully available. These Premium modules are waiting when you upgrade:</p><ul className="plan-features">{lockedPremiumFeatures.map(feature => <li key={feature}><span className="lock-icon" aria-hidden="true">🔒</span>{FEATURE_LABELS[feature]}</li>)}</ul></> : <p className="muted">All Premium modules are active: {Object.values(PREMIUM_SECTIONS).filter((feature, index, all) => all.indexOf(feature) === index).map(feature => FEATURE_LABELS[feature]).join(", ")}.</p>}</section>}</section>
      <section id="intelligence" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Operations intelligence">
        <div className="card-head">
          <div><span className="kicker">LIVE OPERATIONS INTELLIGENCE</span><h2>Command centre</h2></div>
          <span className="fresh">{operationsAlerts ? `${operationsAlerts.counts.critical} critical · ${operationsAlerts.counts.warning} warning · ${operationsAlerts.counts.info} info · checked ${new Date(operationsAlerts.generatedAt).toLocaleTimeString("en-KE")}` : "Alerts unavailable"}</span>
        </div>
        {analytics ? (
          <>
            <div className="stats">
              <Stat label="Verified collections" value={formatMinor(analytics.summary.revenue.verifiedMinor, analytics.summary.revenue.currency)} total={null} note={`${formatMinor(analytics.summary.revenue.mpesaMinor, analytics.summary.revenue.currency)} M-Pesa · ${formatMinor(analytics.summary.revenue.cashMinor, analytics.summary.revenue.currency)} cash`} />
              <Stat label="On-time starts" value={analytics.summary.onTimeStarts.percentage === null ? "No data" : `${analytics.summary.onTimeStarts.percentage}%`} total={null} note={`${analytics.summary.onTimeStarts.onTime} of ${analytics.summary.onTimeStarts.measured} measured departures`} />
              <Stat label="Seat occupancy" value={analytics.summary.occupancy.percentage === null ? "No data" : `${analytics.summary.occupancy.percentage}%`} total={null} note={`${analytics.summary.occupancy.seatsSold} of ${analytics.summary.occupancy.seatsOffered} offered seats`} />
              <Stat label="Passengers carried" value={analytics.summary.bookings.seatsSold} total={analytics.summary.passengers.unique} note="Total seats sold · unique passengers" />
            </div>
            <p className="muted">Reporting window: {formatRange(analytics.range)} · {analytics.summary.trips.total} trips ({analytics.summary.trips.completed} completed, {analytics.summary.trips.active} active, {analytics.summary.trips.cancelled} cancelled). {analytics.summary.incidents.open} open incident{analytics.summary.incidents.open === 1 ? "" : "s"}.</p>
            <div className="inline-actions export-actions">
              {(["summary", "routes", "daily", "alerts"] as OperationsExportDataset[]).map(dataset => <button type="button" className="action-button small" key={dataset} disabled={exportingDataset !== null} onClick={() => void exportOperations(dataset)}>{exportingDataset === dataset ? "Exporting…" : `Export ${dataset} CSV`}</button>)}
            </div>
          </>
        ) : (
          <p className="muted">{analyticsError ? `Daily KPIs are unavailable: ${analyticsError}` : "Daily KPIs, route performance and CSV exports are available to SACCO admins."}</p>
        )}
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">ATTENTION QUEUE</span><h2>Operational alerts ({operationsAlerts?.counts.total ?? 0})</h2></div></div>
        {operationsAlerts?.alerts.length ? (
          <div className="ops-alert-list">{operationsAlerts.alerts.map(alert => <AlertRow key={alert.id} alert={alert} onNavigate={() => setActiveSection(alert.actionTarget)} />)}</div>
        ) : <Empty text="No operational alerts right now." />}
        {analytics && (
          <>
            <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">ROUTE PERFORMANCE</span><h2>Route analytics</h2></div></div>
            {analytics.byRoute.length ? (
              <div className="table-scroll"><table className="data-table"><thead><tr><th>Route</th><th>Trips</th><th>Completed</th><th>Seats sold</th><th>Revenue</th><th>Occupancy</th><th>On-time</th><th>Avg start delay</th></tr></thead><tbody>{analytics.byRoute.map((row: RoutePerformanceRow) => <tr key={row.routeId}><td>{row.routeName}</td><td>{row.trips}</td><td>{row.completed}</td><td>{row.seatsSold}</td><td>{formatMinor(row.revenueMinor, row.currency)}</td><td>{row.occupancyPercentage === null ? "—" : `${row.occupancyPercentage}%`}</td><td>{row.onTimePercentage === null ? "—" : `${row.onTimePercentage}%`}</td><td>{row.averageStartDelayMinutes === null ? "—" : `${row.averageStartDelayMinutes} min`}</td></tr>)}</tbody></table></div>
            ) : <Empty text="No trips fall inside this reporting window." />}
            <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">DAILY TREND</span><h2>Daily operations</h2></div></div>
            {analytics.daily.length ? (
              <div className="table-scroll"><table className="data-table"><thead><tr><th>Date (EAT)</th><th>Trips</th><th>Completed</th><th>Seats sold</th><th>Revenue</th></tr></thead><tbody>{analytics.daily.map((row: DailyOperationsRow) => <tr key={row.date}><td>{row.date}</td><td>{row.trips}</td><td>{row.completed}</td><td>{row.seatsSold}</td><td>{formatMinor(row.revenueMinor, row.currency)}</td></tr>)}</tbody></table></div>
            ) : <Empty text="No daily activity inside this reporting window." />}
          </>
        )}
      </section>
      <section id="fleet" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">FLEET REGISTER</span><h2>Register any transit vehicle</h2></div></div><form className="manage-form" onSubmit={createVehicle}><label>Fleet number<input required value={vehicleDraft.fleetNumber} onChange={event => setVehicleDraft({ ...vehicleDraft, fleetNumber: event.target.value })} /></label><label>Number plate<input required value={vehicleDraft.plateNumber} onChange={event => setVehicleDraft({ ...vehicleDraft, plateNumber: event.target.value })} /></label><label>Vehicle class<select value={vehicleDraft.vehicleClass} onChange={event => { const vClass = event.target.value; const defaultCap = vClass === "SHUTTLE" ? "8" : vClass === "FOURTEEN_SEATER" ? "14" : vClass === "MINIBUS" ? "33" : "62"; setVehicleDraft({ ...vehicleDraft, vehicleClass: vClass, capacity: defaultCap }); }}><option value="FOURTEEN_SEATER">14-Seater Standard Matatu (Nissan/Toyota HiAce)</option><option value="MINIBUS">25-33 Seater Minibus (Rosa/Coaster/FRR)</option><option value="BUS">40-67 Seater Coach / Bus (Scania/Isuzu FSR/Hino)</option><option value="SHUTTLE">7-10 Seater Executive Shuttle (Noah/Voxy/Alphard)</option></select></label><label>Model / Body type<input placeholder="e.g. Isuzu FRR 33-seater" value={vehicleDraft.modelName} onChange={event => setVehicleDraft({ ...vehicleDraft, modelName: event.target.value })} /></label><label>Seat capacity<input required type="number" min="1" max="120" value={vehicleDraft.capacity} onChange={event => setVehicleDraft({ ...vehicleDraft, capacity: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add vehicle</button></form><div className="rows">{resources.vehicles.map(vehicle => <div className="row" key={vehicle.id}><span className="vehicle-icon">▰</span><div><strong>{vehicle.fleetNumber}</strong><small>{vehicle.plateNumber} · {vehicle.capacity} seats ({vehicle.vehicleClass?.replace("_", " ") ?? "Transit"}{vehicle.modelName ? ` · ${vehicle.modelName}` : ""})</small></div><span>{vehicle.assignments?.map(assignment => assignment.driver.user.displayName).join(", ") || "No driver assigned"}</span></div>)}</div></section>
      <section id="drivers" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Driver management">
        <div className="card-head"><div><span className="kicker">DRIVER MANAGEMENT</span><h2>Drivers ({driversList.length})</h2></div><label className="global-search" style={{ maxWidth: 260 }}><span aria-hidden="true">⌕</span><input aria-label="Search drivers" placeholder="Filter drivers…" value={directoryQuery} onChange={event => setDirectoryQuery(event.target.value)} /></label></div>
        {visibleDrivers.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Driver</th><th scope="col">Phone</th><th scope="col">Licence</th><th scope="col">Verification</th><th scope="col">Assigned vehicles</th><th scope="col">Active routes</th><th scope="col">Status</th></tr></thead><tbody>
            {visibleDrivers.map(driver => <tr key={driver.id}>
              <td><div className="profile-chip"><span className="avatar">{driver.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{driver.displayName}</strong></div></div></td>
              <td>{driver.phone}</td>
              <td><code>{driver.licenseNo}</code></td>
              <td>{driver.verifiedAt ? <span className="status-pill completed">Verified {new Date(driver.verifiedAt).toLocaleDateString("en-KE")}</span> : <span className="status-pill scheduled">Pending</span>}</td>
              <td>{driver.assignedVehicles.length ? driver.assignedVehicles.map(v => `${v.fleetNumber} (${v.plateNumber})`).join(", ") : <span className="muted">Unassigned</span>}</td>
              <td>{driver.assignedRoutes.length ? driver.assignedRoutes.join(" · ") : <span className="muted">—</span>}</td>
              <td><span className={`status-pill ${driver.membershipStatus === "ACTIVE" ? "completed" : driver.membershipStatus === "SUSPENDED" ? "critical" : "scheduled"}`}>{driver.membershipStatus.replace("_", " ")}</span></td>
            </tr>)}
          </tbody></table></div>
        ) : <Empty text={directoryQuery ? "No drivers match this filter." : "No drivers are registered for this SACCO."} />}
        <p className="muted">Vehicle and route assignments, and driver suspension, are managed by your platform administrator through the creator console.</p>
      </section>
      <section id="passengers" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Passenger management">
        <div className="card-head"><div><span className="kicker">PASSENGER MANAGEMENT</span><h2>Passengers ({passengersList.length})</h2></div><span className="fresh">{passengersList.length ? `${passengersList.reduce((sum, p) => sum + p.totalTrips, 0)} lifetime trips` : "No trips yet"}</span></div>
        {visiblePassengers.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Passenger</th><th scope="col">Phone</th><th scope="col">Registered</th><th scope="col">Total trips</th><th scope="col">Completed</th><th scope="col">Active bookings</th><th scope="col">Paid</th><th scope="col">Last trip</th></tr></thead><tbody>
            {visiblePassengers.map(passenger => <tr key={passenger.id}>
              <td><strong>{passenger.displayName}</strong></td>
              <td>{passenger.phone}</td>
              <td>{new Date(passenger.registeredAt).toLocaleDateString("en-KE", { dateStyle: "medium" })}</td>
              <td>{passenger.totalTrips}</td>
              <td>{passenger.completedTrips}</td>
              <td>{passenger.activeBookings}</td>
              <td>{formatMinor(passenger.totalPaidMinor, passenger.currency)}</td>
              <td>{passenger.lastTripAt ? new Date(passenger.lastTripAt).toLocaleDateString("en-KE", { dateStyle: "medium" }) : "—"}</td>
            </tr>)}
          </tbody></table></div>
        ) : <Empty text={directoryQuery && passengersList.length ? "No passengers match this filter." : "No passengers have booked trips on your routes yet."} />}
      </section>
      <section id="routes" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">ROUTES & FARES</span><h2>Manage routes</h2></div></div><form className="manage-form" onSubmit={createRoute}><label>Route name<input required value={routeDraft.name} onChange={event => setRouteDraft({ ...routeDraft, name: event.target.value })} /></label><label>Origin<input required value={routeDraft.origin} onChange={event => setRouteDraft({ ...routeDraft, origin: event.target.value })} /></label><label>Destination<input required value={routeDraft.destination} onChange={event => setRouteDraft({ ...routeDraft, destination: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add route</button></form><div className="rows">{resources.routes.map(route => <div className="row route-row" key={route.id}><div><strong>{route.name}</strong><small>{route.origin} → {route.destination}</small><small>{route.stages?.map(stage => `${stage.sequence}. ${stage.name}`).join(" · ") || "Add stages below"}</small></div><i className={route.active ? "on" : "off"}>{route.active ? "Active" : "Inactive"}</i></div>)}</div><div className="form-grid"><form className="manage-form" onSubmit={addStage}><h3>Add route stage</h3><label>Route<select required value={stageDraft.routeId} onChange={event => setStageDraft({ ...stageDraft, routeId: event.target.value })}><option value="">Select route</option>{resources.routes.map(route => <option value={route.id} key={route.id}>{route.name}</option>)}</select></label><label>Stage name<input required value={stageDraft.name} onChange={event => setStageDraft({ ...stageDraft, name: event.target.value })} /></label><label>Sequence<input required type="number" min="1" value={stageDraft.sequence} onChange={event => setStageDraft({ ...stageDraft, sequence: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add stage</button></form><form className="manage-form" onSubmit={addFare}><h3>Set fare</h3><label>Route<select required value={fareDraft.routeId} onChange={event => setFareDraft({ ...fareDraft, routeId: event.target.value, fromStageId: "", toStageId: "" })}><option value="">Select route</option>{resources.routes.map(route => <option value={route.id} key={route.id}>{route.name}</option>)}</select></label><label>Pickup<select required value={fareDraft.fromStageId} onChange={event => setFareDraft({ ...fareDraft, fromStageId: event.target.value })}><option value="">Select pickup</option>{selectedFareRoute?.stages?.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label><label>Destination<select required value={fareDraft.toStageId} onChange={event => setFareDraft({ ...fareDraft, toStageId: event.target.value })}><option value="">Select destination</option>{selectedFareRoute?.stages?.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label><label>Fare (KES)<input required type="number" min="0.01" step="0.01" value={fareDraft.amount} onChange={event => setFareDraft({ ...fareDraft, amount: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Save fare</button></form></div></section>
      <section id="radar" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Fleet GPS radar">
        <div className="card-head"><div><span className="kicker">DRIVER GPS REPORTS</span><h2>Fleet GPS Radar</h2></div><span className="fresh">{radarUpdatedAt ? `Checked ${new Date(radarUpdatedAt).toLocaleTimeString("en-KE")} · polls every 30s` : "GPS status unavailable"}</span></div>
        <Suspense fallback={<p role="status">Loading Leaflet map…</p>}>
          <LiveLeafletMap
            title="Live fleet map"
            items={mapItems}
            saccoId={resources.sacco?.id ?? ""}
            apiBaseUrl={apiBaseUrl}
            token={sessionStorage.getItem("matatu_admin_token") ?? ""}
            emptyMessage="No active fleet trips are currently reporting GPS."
            tileUrl={import.meta.env.VITE_MAP_TILE_URL}
            tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
          />
        </Suspense>
        {radarError && <div className="notice error" role="alert">GPS refresh failed: {radarError}. The last successful positions may now be stale.</div>}
        {fleetRadar.length ? (
          <div className="radar-grid">
            {fleetRadar.map(item => {
              const ageMs = item.location ? Date.now() - new Date(item.location.recordedAt).getTime() : Number.POSITIVE_INFINITY;
              const gpsFresh = Boolean(item.location && item.isFresh && ageMs >= 0 && ageMs <= 90_000);
              return <div className="radar-card" key={item.tripId}>
                <div className="card-head">
                  <div>
                    <strong>{item.vehicle.fleetNumber} ({item.vehicle.plateNumber})</strong>
                    <small>{item.vehicle.vehicleClass?.replace("_", " ")} · {item.route.name}</small>
                  </div>
                  <span className={`status-pill ${gpsFresh ? "in_transit" : "scheduled"}`}>{gpsFresh ? "Fresh GPS" : item.location ? "Stale GPS" : "No GPS data"}</span>
                </div>
                <div className="radar-telemetry">
                  {item.location ? (
                    <>
                      <p><strong>Coordinates:</strong> {item.location.latitude.toFixed(5)}, {item.location.longitude.toFixed(5)}</p>
                      <p className="muted"><small>{item.location.accuracyM !== null && item.location.accuracyM !== undefined ? `Accuracy: ±${Math.round(item.location.accuracyM)}m · ` : ""}Recorded: {new Date(item.location.recordedAt).toLocaleTimeString("en-KE")}</small></p>
                    </>
                  ) : (
                    <p className="muted">No GPS breadcrumb has been received for this trip.</p>
                  )}
                  <ProgressBlock progress={item.progress} />
                  <p><strong>Driver:</strong> {item.driver.name} ({item.driver.phone})</p>
                </div>
              </div>;
            })}
          </div>
        ) : <Empty text={radarError ? "Fleet GPS data could not be loaded." : "No active trips currently have GPS records for this SACCO."} />}
      </section>
      <section id="trips" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">TRIP SCHEDULE</span><h2>Schedule a trip</h2></div></div><form className="manage-form" onSubmit={createTrip}><label>Route<select required value={tripDraft.routeId} onChange={event => setTripDraft({ ...tripDraft, routeId: event.target.value })}><option value="">Select route</option>{resources.routes.map(route => <option key={route.id} value={route.id}>{route.name}</option>)}</select></label><label>Vehicle<select required value={tripDraft.vehicleId} onChange={event => { const vehicleId = event.target.value; const vehicle = resources.vehicles.find(item => item.id === vehicleId); setTripDraft({ ...tripDraft, vehicleId, driverId: vehicle?.assignments?.[0]?.driverId ?? "" }); }}><option value="">Select vehicle</option>{resources.vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.fleetNumber} · {vehicle.plateNumber}</option>)}</select></label><label>Assigned driver<select required value={tripDraft.driverId} onChange={event => setTripDraft({ ...tripDraft, driverId: event.target.value })}><option value="">Select driver</option>{assignedDrivers.map(assignment => <option key={assignment.driverId} value={assignment.driverId}>{assignment.driver.user.displayName}</option>)}</select></label><label>Departure time<input required type="datetime-local" value={tripDraft.scheduledAt} onChange={event => setTripDraft({ ...tripDraft, scheduledAt: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId || assignedDrivers.length === 0}>Schedule trip</button></form><p className="muted">{assignedDrivers.length === 0 ? "Choose a vehicle with an assigned driver. Driver assignments are managed by your platform administrator." : "Only drivers already assigned to the selected vehicle can be scheduled."}</p></section>
      <section id="payments" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="M-Pesa payments">
        <div className="card-head"><div><span className="kicker">M-PESA PAYMENTS</span><h2>Payment transactions</h2></div><label className="global-search" style={{ maxWidth: 240 }}><span aria-hidden="true">⌕</span><input aria-label="Search payments" placeholder="Search reference, passenger…" value={directoryQuery} onChange={event => setDirectoryQuery(event.target.value)} /></label></div>
        {paymentTotals ? (
          <section className="stats">
            <Stat label="Verified collections" value={formatMinor(paymentTotals.verifiedMinor, paymentTotals.currency)} total={null} note={`${paymentTotals.verifiedCount} verified transactions`} />
            <Stat label="M-Pesa" value={formatMinor(paymentTotals.mpesaMinor, paymentTotals.currency)} total={null} note="Confirmed via Daraja callback" />
            <Stat label="Cash (walk-in)" value={formatMinor(paymentTotals.cashMinor, paymentTotals.currency)} total={null} note="Counter collections" />
            <Stat label="Pending" value={paymentTotals.pendingCount} total={null} ratio={paymentTotals.verifiedCount + paymentTotals.pendingCount ? paymentTotals.pendingCount / (paymentTotals.verifiedCount + paymentTotals.pendingCount) : null} note={formatMinor(paymentTotals.pendingMinor, paymentTotals.currency) + " awaiting confirmation"} />
          </section>
        ) : <p className="muted">Payment totals are unavailable for this workspace.</p>}
        <p className="muted">A transaction is only counted verified from the server-confirmed Daraja callback. Failed: {paymentTotals?.failedCount ?? 0} · Refunded: {paymentTotals?.refundedCount ?? 0}. {paymentTotals && paymentTotals.verifiedCount === 0 ? "No verified payments recorded yet — initiate an STK checkout or record a cash walk-in booking." : ""}</p>
        {visiblePayments.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Date</th><th scope="col">Booking</th><th scope="col">Passenger</th><th scope="col">Route</th><th scope="col">Phone</th><th scope="col">Provider</th><th scope="col">M-Pesa receipt</th><th scope="col">Amount</th><th scope="col">Status</th></tr></thead><tbody>
            {visiblePayments.map(payment => <tr key={payment.id}>
              <td>{new Date(payment.createdAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td>
              <td><code>{payment.bookingReference}</code></td>
              <td>{payment.passengerName}</td>
              <td>{payment.routeName || "—"}</td>
              <td>{payment.phone ?? "—"}</td>
              <td><span className="badge">{payment.provider.replace(/_/g, " ")}</span></td>
              <td>{payment.providerRef ? <code>{payment.providerRef}</code> : <span className="muted">Pending</span>}</td>
              <td><strong>{payment.currency} {(payment.amountMinor / 100).toFixed(2)}</strong></td>
              <td><span className={`status-pill ${payment.status === "VERIFIED" ? "completed" : payment.status === "PENDING" ? "scheduled" : payment.status === "REFUNDED" ? "medium" : "critical"}`}>{payment.status}</span></td>
            </tr>)}
          </tbody></table></div>
        ) : <Empty text={directoryQuery && paymentRows.length ? "No payments match this search." : "No payment transactions recorded for this SACCO yet."} />}
      </section>
      {user.role === "SACCO_ADMIN" && <section id="finance" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Financial split ledger">
        <div className="card-head"><div><span className="kicker">FINANCIAL RECONCILIATION</span><h2>SACCO Split Ledger</h2></div></div>
        <div className="stats">
          <Stat label="Owner payouts accrued (KES)" value={ledgerSummary ? (ledgerSummary.ownerPayoutMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} ratio={ledgerSummary && ledgerSummary.ownerPayoutMinor > 0 ? ledgerSummary.payoutsSettledMinor / ledgerSummary.ownerPayoutMinor : null} note="Confirmed settlement against owner share" />
          <Stat label="Payouts settled (KES)" value={ledgerSummary ? (ledgerSummary.payoutsSettledMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} note="B2C payouts confirmed with the provider" />
          <Stat label="SACCO revenue (KES)" value={ledgerSummary ? (ledgerSummary.saccoShareMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} note="Management share accrued to the SACCO" />
          <Stat label="Platform fees (KES)" value={ledgerSummary ? (ledgerSummary.platformFeeMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} note="Platform share accrued from completed trips" />
        </div>
        <form className="manage-form" onSubmit={handleDisburse}>
          <h3>Automated M-Pesa B2C Payout</h3>
          <p className="notice">Payouts follow the server&apos;s PAYOUT_MODE. Simulated mode is development-only and never moves money or writes a ledger entry. Live mode submits the request to M-Pesa and settles only when the B2C result callback, or an operator reconciliation, confirms the outcome.</p>
          <label>Recipient phone<input required placeholder="07xx xxx xxx" value={disburseDraft.phone} onChange={e => setDisburseDraft({ ...disburseDraft, phone: e.target.value })} /></label>
          <label>Amount (KES)<input required type="number" min="1" value={disburseDraft.amount} onChange={e => setDisburseDraft({ ...disburseDraft, amount: e.target.value })} /></label>
          <label>Payout type<select value={disburseDraft.accountType} onChange={e => setDisburseDraft({ ...disburseDraft, accountType: e.target.value as any })}><option value="VEHICLE_OWNER_PAYOUT">Vehicle owner earnings</option><option value="DRIVER_DAILY_ALLOWANCE">Driver daily wage</option></select></label>
          <label>Remarks<input required value={disburseDraft.remarks} onChange={e => setDisburseDraft({ ...disburseDraft, remarks: e.target.value })} /></label>
          <button disabled={loading || !workspaceLoaded || !saccoId}>Disburse via M-Pesa</button>
        </form>
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">PAYOUT LIFECYCLE</span><h2>Recent Payouts</h2></div></div>
        {payoutsList.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Requested</th><th>Recipient</th><th>Type</th><th>Amount</th><th>Mode</th><th>Status</th><th>Action</th></tr></thead><tbody>{payoutsList.map(payout => <tr key={payout.id}>
            <td>{new Date(payout.requestedAt).toLocaleString("en-KE")}</td>
            <td>{payout.phone}</td>
            <td><span className="badge">{payout.accountType.replace(/_/g, " ")}</span></td>
            <td><strong>{payout.currency} {(payout.amountMinor / 100).toFixed(2)}</strong></td>
            <td>{payout.mode}</td>
            <td><span className="badge">{payout.status.replace(/_/g, " ")}</span>{payout.resultDescription ? <><br /><small>{payout.resultDescription}</small></> : null}</td>
            <td>{["PENDING", "RECONCILIATION_REQUIRED"].includes(payout.status)
              ? <div className="inline-actions"><button type="button" disabled={reconcilingPayoutId === payout.id} onClick={() => void handleReconcilePayout(payout, "PAID")}>Mark paid</button><button type="button" className="link" disabled={reconcilingPayoutId === payout.id} onClick={() => void handleReconcilePayout(payout, "FAILED")}>Mark failed</button></div>
              : <code>{payout.providerRef ?? "—"}</code>}</td>
          </tr>)}</tbody></table></div>
        ) : <Empty text="No payouts have been requested for this SACCO yet." />}
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">LEDGER HISTORY</span><h2>Disbursement & Revenue Trail</h2></div></div>
        {ledgerEntries.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Date</th><th>Ref</th><th>Type</th><th>Amount</th></tr></thead><tbody>{ledgerEntries.map(e => <tr key={e.id}><td>{new Date(e.createdAt).toLocaleString("en-KE")}</td><td><code>{e.reference}</code></td><td><span className="badge">{e.accountType.replace(/_/g, " ")}</span></td><td><strong>{e.currency} {(e.amountMinor / 100).toFixed(2)}</strong></td></tr>)}</tbody></table></div>
        ) : <Empty text="No ledger disbursements recorded yet." />}
      </section>}
      {user.role === "SACCO_ADMIN" && <section id="refunds" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Passenger refund review">
        <div className="card-head"><div><span className="kicker">PASSENGER REFUNDS</span><h2>Refund review queue</h2></div><span className="count">{refundQueue.length}</span></div>
        {refundQueue.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Requested</th><th>Booking</th><th>Passenger</th><th>Route</th><th>Amount</th><th>Policy</th><th>Status</th><th>Action</th></tr></thead><tbody>{refundQueue.map(refund => <tr key={refund.id}>
            <td>{new Date(refund.requestedAt).toLocaleString("en-KE")}</td>
            <td><code>{refund.bookingReference}</code><br /><small>{new Date(refund.departureAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</small></td>
            <td>{refund.passengerName}</td>
            <td>{refund.routeName}</td>
            <td><strong>{refund.currency} {(refund.amountMinor / 100).toFixed(2)}</strong></td>
            <td><span className="badge">{refund.policy.replace(/_/g, " ")}</span></td>
            <td><span className="badge">{refund.status}</span>{refund.reason ? <><br /><small>{refund.reason}</small></> : null}</td>
            <td>{refund.status === "PAID" ? <small>{refund.paidAt ? new Date(refund.paidAt).toLocaleDateString("en-KE") : "Paid"}</small> : <button type="button" className="action-button small" onClick={() => setRefundReview({ item: refund, status: refund.status === "APPROVED" ? "PAID" : "APPROVED", note: "" })}>Review</button>}</td>
          </tr>)}</tbody></table></div>
        ) : <Empty text="No refund requests are waiting for review." />}
        {refundReview && (
          <div className="manifest-modal" role="dialog" aria-modal="true" aria-label="Review passenger refund">
            <div className="manifest-box">
              <div className="card-head">
                <div>
                  <span className="kicker">REFUND DECISION</span>
                  <h3>{refundReview.item.bookingReference} · {refundReview.item.passengerName}</h3>
                  <small>{refundReview.item.routeName} · {refundReview.item.currency} {(refundReview.item.amountMinor / 100).toFixed(2)} · {refundReview.item.policy.replace(/_/g, " ")} policy</small>
                </div>
                <button type="button" className="link" onClick={() => setRefundReview(null)}>✕ Close</button>
              </div>
              <form className="manage-form" onSubmit={submitRefundReview}>
                <label>Decision<select value={refundReview.status} onChange={event => setRefundReview({ ...refundReview, status: event.target.value as typeof refundReview.status })}>
                  {refundReview.item.status === "REQUESTED"
                    ? <><option value="APPROVED">Approve refund</option><option value="REJECTED">Reject refund</option></>
                    : <option value="PAID">Mark as paid</option>}
                </select></label>
                <label>Review note (optional)<input maxLength={500} placeholder="Decision context for the audit trail" value={refundReview.note} onChange={event => setRefundReview({ ...refundReview, note: event.target.value })} /></label>
                <button disabled={loading}>{loading ? "Saving…" : "Save refund decision"}</button>
              </form>
            </div>
          </div>
        )}
      </section>}
      <section id="incidents" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Incident management">
        <div className="card-head"><div><span className="kicker">SAFETY & DISPATCH</span><h2>Report Operational Incident</h2></div></div>
        <form className="manage-form" onSubmit={reportIncident}>
          <label>Category<select value={incidentDraft.category} onChange={e => setIncidentDraft({ ...incidentDraft, category: e.target.value })}><option value="BREAKDOWN">Vehicle breakdown</option><option value="ACCIDENT">Road accident</option><option value="OVER_SPEEDING">Over-speeding violation</option><option value="POLICE_STOPPAGE">Police inspection / stoppage</option><option value="PASSENGER_DISPUTE">Passenger dispute</option><option value="OTHER">Other incident</option></select></label>
          <label>Severity<select value={incidentDraft.severity} onChange={e => setIncidentDraft({ ...incidentDraft, severity: e.target.value })}><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option><option value="CRITICAL">Critical</option></select></label>
          <label>Vehicle<select value={incidentDraft.vehicleId} onChange={e => setIncidentDraft({ ...incidentDraft, vehicleId: e.target.value })}><option value="">None / General</option>{resources.vehicles.map(v => <option key={v.id} value={v.id}>{v.fleetNumber} ({v.plateNumber})</option>)}</select></label>
          <label>Description<input required placeholder="Provide incident details, location, or status" value={incidentDraft.description} onChange={e => setIncidentDraft({ ...incidentDraft, description: e.target.value })} /></label>
          <button disabled={loading || !workspaceLoaded || !saccoId}>Log incident</button>
        </form>
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">INCIDENT LOG</span><h2>Active incident reports ({incidentsList.length})</h2></div></div>
        {incidentsList.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Time</th><th>Severity</th><th>Category</th><th>Vehicle</th><th>Status</th><th>Description</th><th>Action</th></tr></thead><tbody>{incidentsList.map(inc => <tr key={inc.id}><td>{new Date(inc.createdAt).toLocaleString("en-KE")}</td><td><span className={`status-pill ${inc.severity.toLowerCase()}`}>{inc.severity}</span></td><td>{inc.category.replace(/_/g, " ")}</td><td>{inc.vehicle?.plateNumber ?? "—"}</td><td><span className="badge">{inc.status}</span>{inc.resolution ? <><br /><small>{inc.resolution}</small></> : null}</td><td>{inc.description}</td><td>{["RESOLVED", "DISMISSED"].includes(inc.status) ? <small>{inc.resolvedAt ? new Date(inc.resolvedAt).toLocaleDateString("en-KE") : "Closed"}</small> : <button type="button" className="action-button small" onClick={() => setIncidentUpdate({ item: inc, status: inc.status === "INVESTIGATING" ? "RESOLVED" : "INVESTIGATING", resolution: "" })}>Update</button>}</td></tr>)}</tbody></table></div>
        ) : <Empty text="No active incidents reported for this SACCO." />}
        {incidentUpdate && (
          <div className="manifest-modal" role="dialog" aria-modal="true" aria-label="Update operational incident">
            <div className="manifest-box">
              <div className="card-head">
                <div>
                  <span className="kicker">INCIDENT UPDATE</span>
                  <h3>{incidentUpdate.item.category.replace(/_/g, " ")} · {incidentUpdate.item.severity}</h3>
                  <small>{incidentUpdate.item.description}</small>
                </div>
                <button type="button" className="link" onClick={() => setIncidentUpdate(null)}>✕ Close</button>
              </div>
              <form className="manage-form" onSubmit={submitIncidentUpdate}>
                <label>New status<select value={incidentUpdate.status} onChange={event => setIncidentUpdate({ ...incidentUpdate, status: event.target.value as typeof incidentUpdate.status })}><option value="INVESTIGATING">Investigating</option><option value="RESOLVED">Resolved</option><option value="DISMISSED">Dismissed</option></select></label>
                <label>Resolution note<input required minLength={5} maxLength={1000} placeholder="What was checked and what is the outcome?" value={incidentUpdate.resolution} onChange={event => setIncidentUpdate({ ...incidentUpdate, resolution: event.target.value })} /></label>
                <button disabled={loading || incidentUpdate.resolution.trim().length < 5}>{loading ? "Saving…" : "Save incident update"}</button>
              </form>
            </div>
          </div>
        )}
      </section>
      <section id="notifications" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Notification centre">
        <div className="card-head"><div><span className="kicker">NOTIFICATION CENTRE</span><h2>Notifications ({notificationsList.length})</h2></div><span className="fresh">{attentionNotifications.length ? `${attentionNotifications.length} needing attention` : "All clear"}</span></div>
        <p className="muted">A rolling feed assembled from real SACCO events — new registrations, payment outcomes, incidents and operational alerts. Notifications are derived at request time; nothing is simulated.</p>
        {notificationsList.length ? (
          <div className="ops-alert-list">{notificationsList.map(note => <div key={note.id} className={`ops-alert ${note.severity === "CRITICAL" ? "critical" : note.severity === "WARNING" ? "warning" : note.severity === "SUCCESS" ? "info" : "info"}`}>
            <span className={`status-pill ${note.severity === "CRITICAL" ? "critical" : note.severity === "WARNING" ? "medium" : note.severity === "SUCCESS" ? "completed" : "scheduled"}`}>{note.severity}</span>
            <div><strong>{note.title}</strong><small>{note.detail}</small><small className="muted">{new Date(note.createdAt).toLocaleString("en-KE")}</small></div>
            {note.actionTarget ? <a href={`#${note.actionTarget}`} onClick={() => setActiveSection(note.actionTarget ?? "overview")}>{note.actionLabel ?? "Open"}</a> : <span className="muted">{note.kind.replace(/_/g, " ")}</span>}
          </div>)}</div>
        ) : <Empty text="No notifications in the last seven days." />}
      </section>
      <section id="ratings" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Driver ratings">
        <div className="card-head"><div><span className="kicker">DRIVER RATINGS</span><h2>Passenger feedback ({ratingsData?.overall.count ?? 0})</h2></div>{ratingsData && ratingsData.overall.count > 0 ? <span className="fresh">{ratingsData.overall.average.toFixed(2)} average</span> : null}</div>
        {ratingsData && ratingsData.overall.count > 0 ? (
          <>
            <section className="stats">
              <Stat label="Average rating" value={`${ratingsData.overall.average.toFixed(2)} ★`} total={null} note={`${ratingsData.overall.count} rated trips`} />
              {ratingsData.overall.distribution.map(bucket => <Stat key={bucket.stars} label={`${bucket.stars} star${bucket.stars > 1 ? "s" : ""}`} value={bucket.count} total={ratingsData.overall.count} ratio={ratingsData.overall.count ? bucket.count / ratingsData.overall.count : null} note={`${bucket.stars}★ received`} />)}
            </section>
            {ratingsData.drivers && ratingsData.drivers.length ? (
              <div className="table-scroll" style={{ marginTop: "1.25rem" }}><table className="data-table"><thead><tr><th scope="col">Driver</th><th scope="col">Average</th><th scope="col">Ratings</th><th scope="col">Distribution</th></tr></thead><tbody>
                {ratingsData.drivers.map(summary => <tr key={summary.driverId}>
                  <td><strong>{driversList.find(d => d.id === summary.driverId)?.displayName ?? ratingsData.items.find(i => i.driverId === summary.driverId)?.driverName ?? summary.driverId}</strong></td>
                  <td><span className="status-pill completed">{summary.average.toFixed(2)} ★</span></td>
                  <td>{summary.count}</td>
                  <td>{summary.distribution.map(b => `${b.stars}★:${b.count}`).join("  ·  ")}</td>
                </tr>)}
              </tbody></table></div>
            ) : null}
            <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">RECENT FEEDBACK</span><h2>Latest ratings</h2></div></div>
            <div className="ops-alert-list">{ratingsData.items.map(rating => <div className="ops-alert info" key={rating.id}>
              <span className="status-pill completed">{rating.stars}★</span>
              <div><strong>{rating.driverName}</strong><small>{rating.comment || "No comment left."}</small><small className="muted">{rating.routeName ? `${rating.routeName} · ` : ""}{new Date(rating.createdAt).toLocaleString("en-KE")} · by {rating.passengerName}</small></div>
            </div>)}</div>
          </>
        ) : <Empty text={ratingsData ? "No passengers have rated a driver yet. Ratings appear after a completed, confirmed trip." : "Driver ratings are unavailable for this workspace."} />}
      </section>
      <section id="reports" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Reports and analytics">
        <div className="card-head"><div><span className="kicker">REPORTS & ANALYTICS</span><h2>Revenue & performance</h2></div></div>
        {analytics ? (
          <>
            <div className="card-head"><div><span className="kicker">DAILY REVENUE (KES)</span><h2>{analytics.daily.length} active days</h2></div></div>
            {analytics.daily.length ? <BarChart rows={analytics.daily.map(day => ({ label: day.date.slice(5), valueMinor: day.revenueMinor }))} currency={analytics.summary.revenue.currency} /> : <Empty text="No daily revenue inside this reporting window." />}
            <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">SEATS SOLD PER ROUTE</span><h2>Route contribution</h2></div></div>
            {analytics.byRoute.length ? <BarChart rows={analytics.byRoute.map(route => ({ label: route.routeName, valueMinor: route.revenueMinor }))} currency={analytics.summary.revenue.currency} /> : <Empty text="No route data in this window." />}
            <div className="inline-actions export-actions" style={{ marginTop: "1.5rem" }}>
              {(["summary", "routes", "daily", "alerts"] as OperationsExportDataset[]).map(dataset => <button type="button" className="action-button small" key={dataset} disabled={exportingDataset !== null} onClick={() => void exportOperations(dataset)}>{exportingDataset === dataset ? "Exporting…" : `Export ${dataset} CSV`}</button>)}
            </div>
          </>
        ) : <p className="muted">Reports, charts and CSV exports are available to SACCO admins. Daily KPIs are computed by the backend from recorded trips and payments.</p>}
      </section>
      <section id="trip-roster" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Scheduled trips">
        <div className="card-head"><div><span className="kicker">OPERATIONS</span><h2>Scheduled trips</h2></div><span className="count">{visibleTrips.length}</span></div>
        {visibleTrips.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Departure</th><th scope="col">Route</th><th scope="col">Vehicle</th><th scope="col">Driver</th><th scope="col">Status</th><th scope="col">Manifest</th></tr></thead><tbody>{visibleTrips.map(trip => <tr key={trip.id}><td>{new Date(trip.scheduledAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td><td>{resources.routes.find(route => route.id === trip.routeId)?.name ?? trip.routeId}</td><td>{resources.vehicles.find(vehicle => vehicle.id === trip.vehicleId)?.plateNumber ?? trip.vehicleId}</td><td>{resources.vehicles.flatMap(vehicle => vehicle.assignments ?? []).find(assignment => assignment.driverId === trip.driverId)?.driver.user.displayName ?? trip.driverId}</td><td><span className={`status-pill ${trip.status.toLowerCase()}`}>{trip.status.replace("_", " ")}</span></td><td><button type="button" className="action-button small" onClick={() => void viewManifest(trip.id)} disabled={manifestLoading}>Manifest</button></td></tr>)}</tbody></table></div> : <Empty text={query ? "No trips match this search." : "No trips have been scheduled."} />}
        {selectedManifest && (
          <div className="manifest-modal" role="dialog" aria-label="Trip Passenger Manifest">
            <div className="manifest-box">
              <div className="card-head">
                <div>
                  <span className="kicker">NTSA PASSENGER MANIFEST</span>
                  <h3>{selectedManifest.route.name} · {selectedManifest.vehicle.plateNumber}</h3>
                  <small>Driver: {selectedManifest.driver.name} ({selectedManifest.driver.phone}) · Departure: {new Date(selectedManifest.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</small>
                </div>
                <button type="button" className="link" onClick={closeManifest}>✕ Close</button>
              </div>
              <p><strong>Total passengers:</strong> {selectedManifest.summary.totalPassengers} ({selectedManifest.summary.totalSeatsBooked}/{selectedManifest.summary.capacity} seats confirmed)</p>
              {selectedManifest.passengers.length > 0 ? (
                <table className="data-table">
                  <thead><tr><th>Ref</th><th>Passenger</th><th>Phone</th><th>Seats</th><th>Boarding</th><th>Status</th><th>Alighting</th><th>Source</th></tr></thead>
                  <tbody>
                    {selectedManifest.passengers.map(p => (
                      <tr key={p.bookingReference}><td><code>{p.bookingReference}</code></td><td>{p.passengerName}</td><td>{p.passengerPhone}</td><td>{p.seatNumbers.length ? p.seatNumbers.join(", ") : p.seats}</td><td>{p.fromStage}</td><td><span className="badge">{p.boardingStatus.replace("_", " ")}</span></td><td>{p.toStage}</td><td><span className="badge">{p.source}</span></td></tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">No confirmed passengers on this trip yet.</p>
              )}
              <form className="manage-form" onSubmit={event => void verifyBoardingPass(event)}>
                <h3>Verify boarding pass</h3>
                <p className="muted" style={{ gridColumn: "1/-1", margin: 0 }}>Paste the code shown on the passenger ticket. Verification succeeds only while the trip is boarding.</p>
                <label>Boarding code<input value={boardingCode} onChange={event => setBoardingCode(event.target.value)} required placeholder="matatu1.…" autoComplete="off" /></label>
                <label>Seat numbers (optional)<input value={boardingSeats} onChange={event => setBoardingSeats(event.target.value)} placeholder="e.g. 3, 4" autoComplete="off" /></label>
                <button type="submit" disabled={boardingBusy || !boardingCode.trim()}>{boardingBusy ? "Verifying…" : "Verify boarding"}</button>
                {boardingError && <p role="alert" className="notice error" style={{ gridColumn: "1/-1", margin: 0 }}>{boardingError}</p>}
                {boardingResult && <p role="status" className="notice success" style={{ gridColumn: "1/-1", margin: 0 }}><strong>{boardingResult.alreadyBoarded ? "Already boarded" : "Boarding verified"}</strong> · {boardingResult.passengerName} · seats {boardingResult.seatNumbers.join(", ")} · {boardingResult.bookingReference}</p>}
              </form>
            </div>
          </div>
        )}
      </section>
      <section id="support" className="card support-panel" aria-labelledby="support-title">
        <div className="card-head"><div><span className="kicker">PREFERENCES & GUIDANCE</span><h2 id="support-title">Settings & help</h2></div></div>
        <div className="support-grid">
          <div className="support-card">
            <label htmlFor="depth-mode">Interface depth</label>
            <select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}>
              <option value="standard">Standard</option><option value="enhanced">Enhanced 3D depth</option>
            </select>
            <p>Enhanced depth adds stronger layered surfaces and elevation. Your device’s reduced-motion preference is respected.</p>
          </div>
          <div className="support-card">
            <strong>Signed-in account</strong>
            <p>{user.displayName} · {user.role.replace("_", " ")}</p>
            <p>Workspace data is scoped to the SACCO selected above. Sign out from the sidebar when using a shared device.</p>
          </div>
        </div>
        <div className="help-list">
          <details><summary>Why is the fleet radar not a map?</summary><p>It reports the latest trip location and freshness from assigned drivers. No location is simulated; the current dashboard uses periodic refresh.</p></details>
          <details><summary>Where do I check payments and collections?</summary><p>The financial ledger shows recorded entries. It is not a daily reconciliation report, and unmatched provider callbacks still need operator follow-up.</p></details>
          <details><summary>Why can’t I see or edit some records?</summary><p>Access depends on your role and active SACCO membership. Confirm the selected SACCO and ask your platform administrator to review your membership if access is missing.</p></details>
        </div>
      </section>
    </main>
  </div>;
}
function Stat({ label, value, total, ratio, note }: { label: string; value: number | string; total: number | null; ratio?: number | null; note?: string }) {
  const railWidth = typeof ratio === "number" && Number.isFinite(ratio) ? Math.max(0, Math.min(100, Math.round(ratio * 100))) : null;
  return <article className="stat"><span>{label}</span><strong>{value}</strong><small>{note ?? (total === null ? "Across registered fleet" : `${total} registered`)}</small>{railWidth !== null && <div className="stat-rail" aria-hidden="true"><i style={{ width: `${railWidth}%` }} /></div>}</article>;
}
function Empty({ text }: { text: string }) { return <div className="empty">{text}</div>; }
function BarChart({ rows, currency }: { rows: Array<{ label: string; valueMinor: number }>; currency: string | null }) {
  const max = Math.max(1, ...rows.map(row => row.valueMinor));
  return <div className="bar-chart" role="img" aria-label="Revenue chart">
    {rows.map((row, index) => <div className="bar-row" key={`${row.label}-${index}`}>
      <span className="bar-label">{row.label}</span>
      <div className="bar-track"><i style={{ width: `${Math.max(2, Math.round((row.valueMinor / max) * 100))}%` }} /></div>
      <span className="bar-value">{formatMinor(row.valueMinor, currency)}</span>
    </div>)}
  </div>;
}
function formatMinor(amountMinor: number, currency: string | null) {
  const formatted = (amountMinor / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (currency) return `${currency} ${formatted}`;
  return amountMinor === 0 ? "0.00" : `${formatted} (mixed currencies)`;
}
function formatRange(range: OperationsAnalytics["range"]) {
  const start = new Date(range.from).toLocaleDateString("en-KE", { dateStyle: "medium" });
  const end = new Date(range.to).toLocaleDateString("en-KE", { dateStyle: "medium" });
  return `${start} to ${end} (${range.days} day${range.days === 1 ? "" : "s"})`;
}
function AlertRow({ alert, onNavigate }: { alert: OperationsAlert; onNavigate: () => void }) {
  return <div className={`ops-alert ${alert.severity.toLowerCase()}`}>
    <span className={`status-pill ${alert.severity.toLowerCase()}`}>{alert.severity}</span>
    <div><strong>{alert.title}</strong><small>{alert.detail}</small><small className="muted">{new Date(alert.createdAt).toLocaleString("en-KE")}</small></div>
    <a href={`#${alert.actionTarget}`} onClick={onNavigate}>{alert.actionLabel}</a>
  </div>;
}
function ProgressBlock({ progress }: { progress: TripProgress }) {
  const eta = progress.destinationEtaAt ? new Date(progress.destinationEtaAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" }) : null;
  return <div className="trip-progress">
    <div className="progress-meter" aria-hidden="true"><i style={{ width: `${progress.progressPercent ?? 0}%` }} /></div>
    <p><strong>{progress.progressPercent === null ? "Progress unavailable" : `${progress.progressPercent}% of route`}</strong>{progress.remainingKm !== null ? ` · ${progress.remainingKm} km remaining` : ""}{progress.speedKph !== null ? ` · ${progress.speedKph} km/h` : ""}</p>
    <p className="muted"><small>{progress.message}</small></p>
    {progress.nextStage && <p><strong>Next:</strong> {progress.nextStage.name}{progress.nextStage.etaMinutes !== null ? ` · ~${progress.nextStage.etaMinutes} min` : ""}{progress.nextStage.etaAt ? ` (${new Date(progress.nextStage.etaAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })})` : ""}</p>}
    {progress.destinationEtaMinutes !== null && <p className="muted"><small>Destination ETA ~{progress.destinationEtaMinutes} min{eta ? ` · ${eta}` : ""}</small></p>}
    <span className={`badge schedule-${progress.scheduleStatus.toLowerCase()}`}>{progress.scheduleStatus.replace("_", " ")}{progress.startDelayMinutes !== null ? ` (${progress.startDelayMinutes > 0 ? "+" : ""}${progress.startDelayMinutes} min)` : ""}</span>
  </div>;
}
export default App;
