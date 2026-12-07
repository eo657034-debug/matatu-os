import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { ApiClientError, MatatuApiClient, endSession, explainError, resumeSession, sessionRejected, sessionToken, startSession } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { AdminAccessStatus, BoardingVerification, DailyOperationsRow, DriverAdminRow, FinancialLedgerEntry, FinancialLedgerSummary, FleetRadarItem, IncidentReportSummary, MfaEnrollment, MfaScope, MfaStatus, MpesaProbeResult, MpesaShortCodeType, NotificationItem, OperationsAlert, OperationsAlertsResponse, OperationsAnalytics, OperationsExportDataset, PayoutSummary, PassengerSummary, PaymentTransactionRow, PaymentTotals, RatingsResponse, RefundQueueItem, RoutePerformanceRow, RouteSummary, SaccoFeature, SaccoMpesaSummary, SaccoPlan, SaccoReconciliationReport, SaccoSummary, StaffInviteCreated, StaffInviteListResponse, StaffInvitePreview, StaffInviteSummary, StaffMemberRow, StaffRole, SubscriptionSummary, TripManifest, TripProgress, TripSummary, UserSummary, VehicleMaintenanceResponse, VehicleSummary } from "@matatu/shared-types";
import { FEATURE_LABELS, planHasFeature } from "@matatu/shared-types";
import { AssistantDock, Icon, InstallApp, Pages, usePageRoute } from "@matatu/ui";

const PREMIUM_SECTIONS: Record<string, SaccoFeature> = {
  intelligence: "analytics_exports",
  reports: "analytics_exports",
  radar: "fleet_map_tracking",
  finance: "finance_ledger_payouts",
  mpesa: "finance_ledger_payouts",
  payments: "finance_ledger_payouts",
  incidents: "incidents_crm",
  drivers: "incidents_crm",
  passengers: "incidents_crm"
};

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
const SESSION_KEY = "matatu_admin_session";
type ResourceState = { sacco: SaccoSummary | null; vehicles: VehicleSummary[]; routes: RouteSummary[]; trips: TripSummary[] };
const empty: ResourceState = { sacco: null, vehicles: [], routes: [], trips: [] };
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
const navigationItems = [
  { id: "overview", label: "Home", icon: "home" },
  { id: "intelligence", label: "Daily insights", icon: "chart" },
  { id: "radar", label: "Live map", icon: "map" },
  { id: "fleet", label: "Vehicles", icon: "bus" },
  { id: "fleetcare", label: "Vehicle care", icon: "wrench" },
  { id: "team", label: "Staff", icon: "users" },
  { id: "drivers", label: "Drivers", icon: "person" },
  { id: "passengers", label: "Passengers", icon: "users" },
  { id: "routes", label: "Routes & fares", icon: "route" },
  { id: "trips", label: "Trips", icon: "calendar" },
  { id: "payments", label: "Payments", icon: "wallet" },
  { id: "finance", label: "Money", icon: "cash" },
  { id: "mpesa", label: "M-Pesa setup", icon: "key" },
  { id: "refunds", label: "Refunds", icon: "refresh" },
  { id: "incidents", label: "Incidents", icon: "warn" },
  { id: "notifications", label: "Alerts", icon: "bell" },
  { id: "ratings", label: "Ratings", icon: "star" },
  { id: "reports", label: "Reports", icon: "file" },
  { id: "support", label: "Help & settings", icon: "help" }
];
const SECTION_IDS = [...navigationItems.map(item => item.id), "trip-roster"];
const SECTION_LABELS: Record<string, string> = { ...Object.fromEntries(navigationItems.map(item => [item.id, item.label])), "trip-roster": "Trip roster" };
type AuthMode = "login" | "request" | "status" | "activate" | "admin-activate" | "forgot" | "reset";
type AuthLanguage = "en" | "sw";
const AUTH_COPY = {
  en: {
    loginTitle: "SACCO Admin", intro: "Use your phone number and password to open your SACCO workspace.",
    phone: "Phone number", password: "Password", signIn: "Sign in", signingIn: "Signing in…",
    forgot: "Forgot password?", request: "Request Admin access", activate: "I have an invitation link or code",
    requestTitle: "Register your SACCO", requestIntro: "Create your Admin account and enter your SACCO details. The Creator reviews the application; access is enabled only after approval and code activation.",
    name: "Your full name", email: "Email address (optional)", saccoName: "SACCO name", registration: "SACCO registration number", sendRequest: "Create account and request access",
    confirmPassword: "Confirm password", adminActivationTitle: "Activate Admin access", adminActivationIntro: "You are signed in to the account that applied. Enter the one-time code shared by the Creator to activate your approved SACCO access.",
    statusTitle: "Check request status", requestCode: "Request code", checkStatus: "Check status",
    forgotTitle: "Reset your password", forgotIntro: "Enter the phone number on your Admin account. We will send instructions if your account is found. If SMS is unavailable or does not arrive, ask the platform Creator for a private recovery link.",
    resetLinkIntro: "Enter the phone number on your Admin account and choose a new password.",
    sendCode: "Send reset code", resetTitle: "Choose a new password", resetCode: "Reset code", newPassword: "New password", changePassword: "Change password",
    activationTitle: "Activate Admin access", activationIntro: "Open your private invitation link or enter the invitation code. Check that the name and SACCO are yours, then choose your password.",
    inviteCode: "Invitation code", checkCode: "Check code", activateAccount: "Activate my account",
    back: "Back to sign in", requestAnother: "Request access for another SACCO", english: "English", kiswahili: "Kiswahili",
    codeHint: "Keep this request code. You will need it to check your application.",
    pending: "Your account and SACCO application are waiting for Creator approval. You cannot access the SACCO dashboard until activation.",
    approved: "Your request is approved. Sign in with the account you registered, then enter the one-time activation code shared by the Creator.",
    rejected: "This request was not approved. Contact the SACCO office if you need help.",
    activated: "Your access is active. You can now sign in with your phone number and password.",
    resetSent: "If we find an Admin account for this number, we will send a reset code by SMS.",
    resetDone: "Your password has been changed. Sign in with your new password.",
    requestSent: "Account created and application submitted. Keep your password and request code; the Creator will review your application."
  },
  sw: {
    loginTitle: "Admin wa SACCO", intro: "Tumia nambari ya simu na nenosiri kufungua akaunti ya SACCO yako.",
    phone: "Nambari ya simu", password: "Nenosiri", signIn: "Ingia", signingIn: "Inaingia…",
    forgot: "Umesahau nenosiri?", request: "Omba ruhusa ya Admin", activate: "Nina kiungo au msimbo wa mwaliko",
    requestTitle: "Sajili SACCO yako", requestIntro: "Unda akaunti yako ya Admin na uweke maelezo ya SACCO. Creator atakagua ombi; ruhusa itaanza baada ya idhini na kuweka msimbo.",
    name: "Majina yako kamili", email: "Barua pepe (si lazima)", saccoName: "Jina la SACCO", registration: "Nambari ya usajili wa SACCO", sendRequest: "Unda akaunti na uombe ruhusa",
    confirmPassword: "Thibitisha nenosiri", adminActivationTitle: "Washa ruhusa ya Admin", adminActivationIntro: "Umeingia kwenye akaunti iliyotuma ombi. Weka msimbo wa mara moja uliotumwa na Creator ili kuwasha ruhusa ya SACCO iliyoidhinishwa.",
    statusTitle: "Angalia hali ya ombi", requestCode: "Msimbo wa ombi", checkStatus: "Angalia hali",
    forgotTitle: "Weka upya nenosiri", forgotIntro: "Weka nambari ya simu ya akaunti yako ya Admin. Tutatuma maelekezo tukipata akaunti. SMS isipofika, mwombe Creator kiungo cha faragha cha kurejesha akaunti.",
    resetLinkIntro: "Weka nambari ya simu ya akaunti yako ya Admin na uchague nenosiri jipya.",
    sendCode: "Tuma msimbo", resetTitle: "Chagua nenosiri jipya", resetCode: "Msimbo wa kuweka upya", newPassword: "Nenosiri jipya", changePassword: "Badilisha nenosiri",
    activationTitle: "Washa akaunti ya Admin", activationIntro: "Fungua kiungo cha mwaliko wa faragha au weka msimbo. Hakikisha jina na SACCO ni vyako, kisha chagua nenosiri.",
    inviteCode: "Msimbo wa mwaliko", checkCode: "Angalia msimbo", activateAccount: "Washa akaunti yangu",
    back: "Rudi kuingia", requestAnother: "Omba ruhusa ya SACCO nyingine", english: "English", kiswahili: "Kiswahili",
    codeHint: "Hifadhi msimbo huu wa ombi. Utahitaji kuangalia ombi lako.",
    pending: "Akaunti na ombi la SACCO vinasubiri idhini ya Creator. Huwezi kufungua dashibodi kabla ya kuwasha akaunti.",
    approved: "Ombi limeidhinishwa. Ingia kwenye akaunti uliyosajili kisha uweke msimbo wa mara moja ulioshirikiwa na Creator.",
    rejected: "Ombi hili halijakubaliwa. Wasiliana na ofisi ya SACCO kwa msaada.",
    activated: "Akaunti yako iko tayari. Sasa unaweza kuingia kwa nambari ya simu na nenosiri.",
    resetSent: "Tukipata akaunti ya Admin ya nambari hii, tutatuma msimbo kwa SMS.",
    resetDone: "Nenosiri limebadilishwa. Ingia kwa nenosiri jipya.",
    requestSent: "Akaunti imeundwa na ombi limetumwa. Hifadhi nenosiri na msimbo wa ombi; Creator atakagua ombi lako."
  }
} as const;

function authErrorMessage(cause: unknown, fallback: string): string {
  if (!(cause instanceof ApiClientError)) return fallback;
  const knownCodes = new Set([
    "AUTH_INVALID", "AUTH_RATE_LIMITED", "SESSION_EXPIRED", "SESSION_INVALID", "SESSION_REUSE_DETECTED",
    "ADMIN_ACCESS_REQUEST_PENDING", "ADMIN_ACCESS_REQUEST_NOT_FOUND", "ADMIN_ACCESS_RATE_LIMITED",
    "ADMIN_ACCESS_ACCOUNT_EXISTS", "ADMIN_ACCESS_ACTIVATION_CODE_INVALID", "ADMIN_ACCESS_ACTIVATION_CODE_UNAVAILABLE",
    "ADMIN_ACCESS_ACTIVATION_CODE_USED", "ADMIN_ACCESS_ACTIVATION_NOT_AVAILABLE", "ADMIN_ACCESS_ACTIVATION_CONFLICT",
    "ADMIN_ACCESS_MEMBERSHIP_NOT_READY",
    "PASSWORD_RESET_INVALID", "PASSWORD_RESET_RATE_LIMITED", "STAFF_INVITE_INVALID", "STAFF_INVITE_USED",
    "STAFF_PHONE_INVALID", "SMS_DELIVERY_UNAVAILABLE", "REQUEST_TIMEOUT", "SACCO_ACCESS_DENIED"
  ]);
  if (cause.code && knownCodes.has(cause.code)) return explainError(cause, fallback);
  if (cause.status === 429) return "Too many attempts. Please wait a few minutes and try again.";
  if (cause.status >= 500) return "We could not complete that request right now. Check your connection and try again.";
  return fallback;
}

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [initialAuthLinks] = useState(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const activation = params.get("activation")?.toUpperCase() ?? "";
    const passwordReset = params.get("password-reset")?.toUpperCase() ?? "";
    if (activation || passwordReset) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    return { activation, passwordReset };
  });
  const activationLinkToken = initialAuthLinks.activation;
  const passwordResetLinkToken = initialAuthLinks.passwordReset;
  const [user, setUser] = useState<UserSummary | null>(null);
  const [resources, setResources] = useState(empty);
  const [saccoId, setSaccoId] = useState(import.meta.env.VITE_SACCO_ID ?? "");
  const [restoreState, setRestoreState] = useState<"idle" | "retrying" | "offline">("idle");
  const [phone, setPhone] = useState(""); const [password, setPassword] = useState(""); const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>(passwordResetLinkToken ? "reset" : activationLinkToken ? "activate" : "login");
  const [authLanguage, setAuthLanguage] = useState<AuthLanguage>("en");
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [requestName, setRequestName] = useState("");
  const [requestEmail, setRequestEmail] = useState("");
  const [requestPassword, setRequestPassword] = useState("");
  const [requestPasswordConfirm, setRequestPasswordConfirm] = useState("");
  const [requestSaccoName, setRequestSaccoName] = useState("");
  const [requestSaccoRegistration, setRequestSaccoRegistration] = useState("");
  const [adminActivationCode, setAdminActivationCode] = useState("");
  const [requestCode, setRequestCode] = useState("");
  const [accessStatus, setAccessStatus] = useState<AdminAccessStatus | null>(null);
  const [resetCode, setResetCode] = useState(passwordResetLinkToken);
  const [resetLinkMode, setResetLinkMode] = useState(Boolean(passwordResetLinkToken));
  const [workspaceLoaded, setWorkspaceLoaded] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [success, setSuccess] = useState<string | null>(null);
  const { page: activeSection, navigate: navigateToSection } = usePageRoute(SECTION_IDS, "overview");
  const setActiveSection = (id: string) => { if (SECTION_IDS.includes(id)) navigateToSection(id); };
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [vehicleDraft, setVehicleDraft] = useState({ fleetNumber: "", plateNumber: "", capacity: "14", vehicleClass: "FOURTEEN_SEATER", modelName: "" });
  const [maintenance, setMaintenance] = useState<VehicleMaintenanceResponse | null>(null);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);
  const [maintenanceVersion, setMaintenanceVersion] = useState(0);
  const [serviceDraft, setServiceDraft] = useState({ vehicleId: "", type: "SERVICE", description: "", cost: "", odometer: "", servicedAt: "", nextServiceKm: "" });
  const [routeDraft, setRouteDraft] = useState({ name: "", origin: "", destination: "" });
  const [stageDraft, setStageDraft] = useState({ routeId: "", name: "", sequence: "1" });
  const [fareDraft, setFareDraft] = useState({ routeId: "", fromStageId: "", toStageId: "", amount: "" });
  const [tripDraft, setTripDraft] = useState({ routeId: "", vehicleId: "", driverId: "", scheduledAt: "" });
  const [selectedManifest, setSelectedManifest] = useState<TripManifest | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [cancellingTripId, setCancellingTripId] = useState<string | null>(null);
  const [boardingCode, setBoardingCode] = useState("");
  const [boardingSeats, setBoardingSeats] = useState("");
  const [boardingResult, setBoardingResult] = useState<BoardingVerification | null>(null);
  const [boardingError, setBoardingError] = useState<string | null>(null);
  const [boardingBusy, setBoardingBusy] = useState(false);
  const [ledgerSummary, setLedgerSummary] = useState<FinancialLedgerSummary | null>(null);
  const [ledgerEntries, setLedgerEntries] = useState<FinancialLedgerEntry[]>([]);
  const [payoutsList, setPayoutsList] = useState<PayoutSummary[]>([]);
  const [reconcilingPayoutId, setReconcilingPayoutId] = useState<string | null>(null);
  const [mpesaSummary, setMpesaSummary] = useState<SaccoMpesaSummary | null>(null);
  const [mpesaDraft, setMpesaDraft] = useState({ environment: "sandbox" as "sandbox" | "production", shortCode: "", shortCodeType: "PAYBILL" as MpesaShortCodeType, consumerKey: "", consumerSecret: "", passkey: "", initiatorName: "", securityCredential: "" });
  const [mpesaBusy, setMpesaBusy] = useState(false);
  const [mpesaEditing, setMpesaEditing] = useState(false);
  const [mpesaError, setMpesaError] = useState<string | null>(null);
  const [mpesaNotice, setMpesaNotice] = useState<string | null>(null);
  const [mpesaProbe, setMpesaProbe] = useState<MpesaProbeResult | null>(null);
  const [reconciliation, setReconciliation] = useState<SaccoReconciliationReport | null>(null);
  const [reconciliationDays, setReconciliationDays] = useState(7);
  const [reconciliationError, setReconciliationError] = useState<string | null>(null);
  const [incidentsList, setIncidentsList] = useState<IncidentReportSummary[]>([]);
  const [incidentUpdate, setIncidentUpdate] = useState<{ item: IncidentReportSummary; status: "INVESTIGATING" | "RESOLVED" | "DISMISSED"; resolution: string } | null>(null);
  const [refundQueue, setRefundQueue] = useState<RefundQueueItem[]>([]);
  const [refundReview, setRefundReview] = useState<{ item: RefundQueueItem; status: "APPROVED" | "REJECTED" | "PAID"; note: string } | null>(null);
  const [incidentDraft, setIncidentDraft] = useState({ category: "BREAKDOWN", severity: "MEDIUM", description: "", vehicleId: "" });
  const [fleetRadar, setFleetRadar] = useState<FleetRadarItem[]>([]);
  const [workspaceWarnings, setWorkspaceWarnings] = useState<string[]>([]);
  const [radarError, setRadarError] = useState<string | null>(null);
  const [radarUpdatedAt, setRadarUpdatedAt] = useState<string | null>(null);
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
  const [subscription, setSubscription] = useState<SubscriptionSummary | null>(null);
  const [subscriptionPhone, setSubscriptionPhone] = useState("");
  const [subscriptionBusy, setSubscriptionBusy] = useState(false);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const [subscriptionNotice, setSubscriptionNotice] = useState<string | null>(null);
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);
  const [mfaStatusError, setMfaStatusError] = useState<string | null>(null);
  const [mfaEnrollment, setMfaEnrollment] = useState<MfaEnrollment | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaIssue, setMfaIssue] = useState<string | null>(null);
  const [mfaNotice, setMfaNotice] = useState<string | null>(null);
  const [removingMfa, setRemovingMfa] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const [regenerateCode, setRegenerateCode] = useState("");
  const [stepUp, setStepUp] = useState<{ scope: MfaScope; needEnrollment: boolean; retry: () => Promise<void> } | null>(null);
  const [stepUpCode, setStepUpCode] = useState("");
  const [stepUpBusy, setStepUpBusy] = useState(false);
  const [stepUpError, setStepUpError] = useState<string | null>(null);
  const [staffList, setStaffList] = useState<StaffMemberRow[]>([]);
  const [staffInvites, setStaffInvites] = useState<StaffInviteSummary[]>([]);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [inviteDraft, setInviteDraft] = useState({ role: "DISPATCHER" as StaffRole, phone: "", displayName: "", licenseNo: "" });
  const [inviteBusy, setInviteBusy] = useState(false);
  const [issuedInvite, setIssuedInvite] = useState<StaffInviteCreated | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [assignmentDraft, setAssignmentDraft] = useState({ driverId: "", vehicleId: "" });
  const [inviteActivation, setInviteActivation] = useState({ token: activationLinkToken, password: "" });
  const [invitePreview, setInvitePreview] = useState<StaffInvitePreview | null>(null);
  const [inviteActivationBusy, setInviteActivationBusy] = useState(false);
  const [inviteActivationError, setInviteActivationError] = useState<string | null>(null);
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
  useEffect(() => {
    if (!activationLinkToken) return;
    setInviteActivationBusy(true);
    void api.previewStaffInvite(activationLinkToken).then(preview => {
      setInvitePreview(preview);
      setInviteActivationError(null);
    }).catch(cause => {
      setInviteActivationError(authErrorMessage(cause, "This invitation link is no longer valid. Ask the platform Creator for a new one."));
    }).finally(() => setInviteActivationBusy(false));
  }, [activationLinkToken]);

  function resolveSaccoId(profile: UserSummary & { memberships?: Array<{ saccoId: string; status: string }> }) {
    const memberships = profile.memberships ?? [];
    const active = memberships.filter(m => m.status === "ACTIVE");
    const pinned = import.meta.env.VITE_SACCO_ID;
    if (pinned && active.some(m => m.saccoId === pinned)) return pinned;
    return active[0]?.saccoId ?? "";
  }

  async function restoreProfile() {
    try {
      const profile = await api.me();
      if (!["SACCO_ADMIN", "DISPATCHER"].includes(profile.role)) { signOut(); setError("Use a SACCO admin or dispatcher account to access this app."); return; }
      setUser(profile);
      setRestoreState("idle");
      const id = resolveSaccoId(profile);
      if (id) {
        setSaccoId(id);
        void loadWorkspace(id, profile.role);
      } else if (profile.role === "SACCO_ADMIN") {
        setSaccoId("");
        setAdminActivationCode("");
        setAuthMode("admin-activate");
      } else {
        signOut();
        setError("This account has no active SACCO membership.");
      }
    } catch (cause) {
      if (sessionRejected(cause)) { signOut(); return; }
      setRestoreState("offline");
    }
  }
  useEffect(() => { if (resumeSession(api, SESSION_KEY)) void restoreProfile(); }, []);
  useEffect(() => { if (user) void refreshMfaStatus(); }, [user]);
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
  useEffect(() => {
    if (!user || !workspaceLoaded || !saccoId) return;
    let active = true;
    setMaintenanceLoading(true);
    api.vehicleMaintenance(saccoId)
      .then(result => { if (active) setMaintenance(result); })
      .catch(() => { if (active) setMaintenance(null); })
      .finally(() => { if (active) setMaintenanceLoading(false); });
    return () => { active = false; };
  }, [user, workspaceLoaded, saccoId, maintenanceVersion]);
  async function loadWorkspace(id: string, role?: UserSummary["role"]) {
    const workspaceId = id.trim();
    if (!workspaceId) { setError("Enter a SACCO ID to load its workspace."); setResources(empty); setWorkspaceLoaded(false); setPlan(null); setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setMpesaSummary(null); setMpesaProbe(null); setMpesaError(null); setMpesaNotice(null); setMpesaDraft({ environment: "sandbox", shortCode: "", shortCodeType: "PAYBILL", consumerKey: "", consumerSecret: "", passkey: "", initiatorName: "", securityCredential: "" }); setMpesaEditing(false); setReconciliation(null); setReconciliationError(null); setRefundQueue([]); setRefundReview(null); setIncidentUpdate(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setOperationsAlerts(null); setAnalytics(null); setAnalyticsError(null); setPassengersList([]); setDriversList([]); setPaymentRows([]); setPaymentTotals(null); setNotificationsList([]); setRatingsData(null); setStaffList([]); setStaffInvites([]); setStaffError(null); setIssuedInvite(null); setAssignmentDraft({ driverId: "", vehicleId: "" }); setMaintenance(null); return; }
    setLoading(true); setError(null); setSuccess(null); setResources(empty); setWorkspaceLoaded(false);
    setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setMpesaSummary(null); setMpesaProbe(null); setMpesaError(null); setMpesaNotice(null); setMpesaDraft({ environment: "sandbox", shortCode: "", shortCodeType: "PAYBILL", consumerKey: "", consumerSecret: "", passkey: "", initiatorName: "", securityCredential: "" }); setMpesaEditing(false); setReconciliation(null); setReconciliationError(null); setRefundQueue([]); setRefundReview(null); setIncidentUpdate(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setOperationsAlerts(null); setAnalytics(null); setAnalyticsError(null); setPassengersList([]); setDriversList([]); setPaymentRows([]); setPaymentTotals(null); setNotificationsList([]); setRatingsData(null); setStaffList([]); setStaffInvites([]); setStaffError(null); setIssuedInvite(null); setAssignmentDraft({ driverId: "", vehicleId: "" });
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
      const canManageStaff = (role ?? user?.role) === "SACCO_ADMIN";
      const [ledgerResult, payoutsResult, refundsResult, incidentsResult, radarResult, alertsResult, analyticsResult, passengersResult, driversResult, paymentsResult, notificationsResult, ratingsResult, staffResult, inviteResult, mpesaResult, reconciliationResult] = await Promise.allSettled([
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
        api.ratings(workspaceId),
        api.staff(workspaceId),
        canManageStaff ? api.staffInvites(workspaceId) : Promise.resolve({ generatedAt: new Date().toISOString(), total: 0, invites: [] } as StaffInviteListResponse),
        entLedger ? api.saccoMpesaSettings(workspaceId) : Promise.resolve(null),
        entLedger ? api.saccoReconciliation(workspaceId) : Promise.resolve(null)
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
      if (staffResult.status === "fulfilled") setStaffList(staffResult.value.members);
      else warnings.push(`Team roster: ${staffResult.reason instanceof Error ? staffResult.reason.message : "Unable to load the staff roster"}`);
      if (inviteResult.status === "fulfilled") setStaffInvites(inviteResult.value.invites);
      else warnings.push(`Staff invites: ${inviteResult.reason instanceof Error ? inviteResult.reason.message : "Unable to load pending staff invites"}`);
      if (mpesaResult.status === "fulfilled" && mpesaResult.value) setMpesaSummary(mpesaResult.value);
      else if (mpesaResult.status === "rejected") warnings.push(`M-Pesa setup: ${mpesaResult.reason instanceof Error ? mpesaResult.reason.message : "Unable to load the M-Pesa configuration"}`);
      if (reconciliationResult.status === "fulfilled" && reconciliationResult.value) { setReconciliation(reconciliationResult.value); setReconciliationError(null); }
      else if (reconciliationResult.status === "rejected") setReconciliationError(reconciliationResult.reason instanceof Error ? reconciliationResult.reason.message : "Unable to load the settlement statement");
      setWorkspaceWarnings(warnings);
      setSaccoId(workspaceId);
      setWorkspaceLoaded(true);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to load SACCO workspace");
    } finally {
      setLoading(false);
    }
  }
  async function login(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null); setAuthNotice(null);
    try {
      const result = await api.login(phone, password);
      if (!["SACCO_ADMIN", "DISPATCHER"].includes(result.user.role)) {
        setError("This account cannot open the SACCO Admin app. Contact the platform Creator for help.");
        return;
      }
      startSession(api, SESSION_KEY, result);
      const profile = await api.me();
      const id = resolveSaccoId(profile);
      if (!id) {
        if (profile.role !== "SACCO_ADMIN") {
          endSession(api, SESSION_KEY);
          setError("Your sign-in worked, but no active SACCO access is assigned to this account. Contact the platform Creator.");
          return;
        }
        setUser(profile);
        setSaccoId("");
        setAdminActivationCode("");
        setAuthMode("admin-activate");
        return;
      }
      setSaccoId(id); setUser(profile); await loadWorkspace(id, profile.role);
    } catch (cause) {
      endSession(api, SESSION_KEY); setUser(null);
      setError(authErrorMessage(cause, "We could not sign you in. Check your phone number and password, then try again."));
    } finally { setLoading(false); }
  }
  async function requestAdminAccess(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null); setAuthNotice(null);
    if (requestPassword !== requestPasswordConfirm) {
      setLoading(false);
      setError("The passwords do not match.");
      return;
    }
    try {
      const result = await api.requestAdminAccess({
        name: requestName, phone, password: requestPassword, ...(requestEmail.trim() ? { email: requestEmail.trim() } : {}),
        saccoName: requestSaccoName, saccoRegistration: requestSaccoRegistration
      });
      setRequestPassword("");
      setRequestPasswordConfirm("");
      setRequestCode(result.requestCode);
      setAccessStatus({ status: "PENDING", saccoName: requestSaccoName, message: null });
      setAuthNotice(AUTH_COPY[authLanguage].requestSent);
      setAuthMode("status");
    } catch (cause) {
      setError(authErrorMessage(cause, "We could not send your request. Check the details and try again."));
    } finally { setLoading(false); }
  }
  async function activateAdminAccount(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null); setAuthNotice(null);
    try {
      const activated = await api.activateAdminAccess(adminActivationCode);
      const profile = await api.me();
      const id = resolveSaccoId(profile);
      if (!id || id !== activated.saccoId) {
        throw new Error("Activation succeeded, but the active SACCO membership could not be confirmed. Refresh your session before continuing.");
      }
      setAdminActivationCode("");
      setUser(profile);
      setSaccoId(id);
      await loadWorkspace(id, profile.role);
    } catch (cause) {
      if (sessionRejected(cause)) signOut();
      setError(authErrorMessage(cause, "We could not activate this account. Confirm you are signed in with the account that applied and check the code."));
    } finally { setLoading(false); }
  }
  async function checkAdminAccessStatus(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null); setAuthNotice(null);
    try {
      setAccessStatus(await api.adminAccessStatus(requestCode));
    } catch (cause) {
      setError(authErrorMessage(cause, "We could not check that request. Check the code and try again."));
    } finally { setLoading(false); }
  }
  async function requestPasswordReset(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null); setAuthNotice(null);
    try {
      const result = await api.requestPasswordReset(phone);
      setAuthNotice(result.message || AUTH_COPY[authLanguage].resetSent);
      setPassword("");
      setResetCode("");
      setResetLinkMode(false);
      setAuthMode("reset");
    } catch (cause) {
      setError(authErrorMessage(cause, "We could not send reset instructions. Check your phone number and try again."));
    } finally { setLoading(false); }
  }
  async function confirmPasswordReset(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null); setAuthNotice(null);
    try {
      await api.confirmPasswordReset({ phone, code: resetCode, password });
      setPassword(""); setResetCode(""); setResetLinkMode(false); setAuthMode("login");
      setAuthNotice(AUTH_COPY[authLanguage].resetDone);
    } catch (cause) {
      setError(authErrorMessage(cause, "We could not change your password. Check the code and try again."));
    } finally { setLoading(false); }
  }
  function signOut() { endSession(api, SESSION_KEY); setUser(null); setAuthMode("login"); setAdminActivationCode(""); setRequestPassword(""); setRequestPasswordConfirm(""); setSaccoId(""); setResources(empty); setWorkspaceLoaded(false); setPlan(null); setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setMpesaSummary(null); setMpesaProbe(null); setMpesaError(null); setMpesaNotice(null); setMpesaDraft({ environment: "sandbox", shortCode: "", shortCodeType: "PAYBILL", consumerKey: "", consumerSecret: "", passkey: "", initiatorName: "", securityCredential: "" }); setMpesaEditing(false); setReconciliation(null); setReconciliationError(null); setReconcilingPayoutId(null); setRefundQueue([]); setRefundReview(null); setIncidentUpdate(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setOperationsAlerts(null); setAnalytics(null); setAnalyticsError(null); setPassengersList([]); setDriversList([]); setPaymentRows([]); setPaymentTotals(null); setNotificationsList([]); setRatingsData(null); setError(null); setSuccess(null); setMfaStatus(null); setMfaStatusError(null); setMfaEnrollment(null); setMfaCode(""); setMfaBusy(false); setMfaIssue(null); setMfaNotice(null); setRemovingMfa(false); setStepUp(null); setStepUpCode(""); setStepUpBusy(false); setStepUpError(null); setStaffList([]); setStaffInvites([]); setStaffError(null); setInviteDraft({ role: "DISPATCHER", phone: "", displayName: "", licenseNo: "" }); setInviteBusy(false); setIssuedInvite(null); setAssignmentDraft({ driverId: "", vehicleId: "" }); setInviteActivation({ token: "", password: "" }); setInvitePreview(null); setInviteActivationBusy(false); setInviteActivationError(null); }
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
  async function cancelTrip(tripId: string) {
    if (!saccoId) return;
    if (!window.confirm("Cancel this trip? Unpaid holds are released, every confirmed fare is queued for a full refund, and passengers plus the driver are notified by SMS.")) return;
    setError(null); setSuccess(null); setCancellingTripId(tripId);
    try {
      const result = await api.cancelTrip(saccoId, tripId);
      await loadWorkspace(saccoId);
      const summary = result.cancellation;
      const refunds = summary.refundAmountMinor > 0
        ? `${summary.refundsRequested} refund(s) for ${formatMinor(summary.refundAmountMinor, summary.currency ?? "KES")}`
        : "no fares to refund";
      const boarded = summary.boardedBookingsNeedingFollowUp > 0
        ? ` ${summary.boardedBookingsNeedingFollowUp} already-boarded booking(s) need manual follow-up.`
        : "";
      setSuccess(`Trip cancelled: ${refunds}, ${summary.expiredHolds} unpaid hold(s) released, ${summary.passengersNotified} passenger(s) notified.${boarded}`);
    } catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to cancel trip"); }
    finally { setCancellingTripId(null); }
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
  async function refreshMfaStatus() {
    try {
      setMfaStatus(await api.mfaStatus());
      setMfaStatusError(null);
    } catch (cause) {
      setMfaStatusError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to load authenticator status");
    }
  }

  async function startMfaEnrollment() {
    setMfaBusy(true); setMfaIssue(null); setMfaNotice(null); setMfaCode("");
    try {
      setMfaEnrollment(await api.mfaEnroll());
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.code === "MFA_ALREADY_ENROLLED") {
        await refreshMfaStatus();
        setMfaIssue("An authenticator is already enrolled for this account.");
      } else {
        setMfaIssue(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to start authenticator enrollment");
      }
    } finally {
      setMfaBusy(false);
    }
  }

  async function confirmMfaEnrollment(event: React.FormEvent) {
    event.preventDefault();
    setMfaBusy(true); setMfaIssue(null);
    try {
      const result = await api.mfaVerifyEnrollment(mfaCode.trim());
      setMfaEnrollment(null); setMfaCode("");
      setRecoveryCodes(result.recoveryCodes); setRecoveryCopied(false);
      setMfaNotice("Authenticator enabled. Save your recovery codes now — they are shown only once.");
      await refreshMfaStatus();
    } catch (cause) {
      setMfaIssue(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "That code could not be verified");
    } finally {
      setMfaBusy(false);
    }
  }

  async function regenerateRecoveryCodes(event: React.FormEvent) {
    event.preventDefault();
    setMfaBusy(true); setMfaIssue(null); setMfaNotice(null); setRecoveryCopied(false);
    try {
      const result = await api.mfaRegenerateRecoveryCodes(regenerateCode.trim());
      setRegenerateCode(""); setRecoveryCodes(result.recoveryCodes);
      setMfaNotice("New recovery codes issued. The previous set stopped working immediately.");
      await refreshMfaStatus();
    } catch (cause) {
      setMfaIssue(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to replace the recovery codes");
    } finally {
      setMfaBusy(false);
    }
  }

  async function copyRecoveryCodes() {
    if (!recoveryCodes) return;
    try {
      await navigator.clipboard.writeText(recoveryCodes.join("\n"));
      setRecoveryCopied(true);
      window.setTimeout(() => setRecoveryCopied(false), 2000);
      setMfaIssue(null);
    } catch {
      setMfaIssue("Copy failed — select the codes and save them manually.");
    }
  }

  async function disableMfa(event: React.FormEvent) {
    event.preventDefault();
    setMfaBusy(true); setMfaIssue(null);
    try {
      setMfaStatus(await api.mfaDisable(mfaCode.trim()));
      setRemovingMfa(false); setMfaCode(""); setRecoveryCodes(null); setMfaNotice("Authenticator removed.");
    } catch (cause) {
      setMfaIssue(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to remove the authenticator");
    } finally {
      setMfaBusy(false);
    }
  }

  async function confirmStepUp(event: React.FormEvent) {
    event.preventDefault();
    if (!stepUp) return;
    if (stepUp.needEnrollment) {
      setStepUp(null);
      document.getElementById("mfa")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setStepUpBusy(true); setStepUpError(null);
    try {
      await api.mfaChallenge(stepUp.scope, stepUpCode.trim());
      const retry = stepUp.retry;
      setStepUp(null); setStepUpCode("");
      await retry();
    } catch (cause) {
      setStepUpError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to confirm the authenticator code");
    } finally {
      setStepUpBusy(false);
    }
  }

  function handleStepUpRequired(cause: unknown, scope: MfaScope, retry: () => Promise<void>): boolean {
    if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
      setStepUp({ scope, needEnrollment: cause.code === "MFA_ENROLLMENT_REQUIRED", retry });
      setStepUpCode(""); setStepUpError(null); setError(cause.message);
      return true;
    }
    return false;
  }

  const canManageSubscription = user?.role === "SACCO_ADMIN";

  useEffect(() => {
    if (!saccoId.trim() || !canManageSubscription || !workspaceLoaded) { setSubscription(null); return; }
    let active = true;
    void api.subscription(saccoId.trim())
      .then(data => { if (active) { setSubscription(data); setSubscriptionError(null); } })
      .catch(() => { if (active) setSubscription(null); });
    return () => { active = false; };
  }, [saccoId, canManageSubscription, workspaceLoaded]);

  // While an M-Pesa request is open, poll so the plan flips to Premium as soon as the callback lands.
  const pendingSubscriptionId = subscription?.pending?.id ?? null;
  useEffect(() => {
    if (!pendingSubscriptionId || !saccoId.trim()) return;
    const timer = window.setInterval(() => {
      void api.subscription(saccoId.trim()).then(setSubscription).catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [pendingSubscriptionId, saccoId]);

  async function startSubscriptionPayment(event: React.FormEvent) {
    event.preventDefault();
    const workspaceId = saccoId.trim();
    if (!workspaceId) return;
    setSubscriptionBusy(true); setSubscriptionError(null); setSubscriptionNotice(null);
    // One key per attempt: a step-up retry must not open a second charge.
    const idempotencyKey = `subscription-${crypto.randomUUID()}`;
    const run = async () => {
      const result = await api.startSubscriptionCheckout(workspaceId, { phone: subscriptionPhone.trim(), idempotencyKey });
      setSubscriptionNotice(result.message ?? "Payment request sent. Confirm it on your phone.");
      setSubscription(await api.subscription(workspaceId));
    };
    try {
      await run();
    } catch (cause) {
      if (!handleStepUpRequired(cause, "billing.subscribe", run)) {
        setSubscriptionError(cause instanceof Error ? cause.message : "Unable to start the subscription payment");
      }
    } finally {
      setSubscriptionBusy(false);
    }
  }

  function refreshSubscription() {
    if (!saccoId.trim()) return;
    setSubscriptionError(null);
    void api.subscription(saccoId.trim())
      .then(setSubscription)
      .catch(cause => setSubscriptionError(cause instanceof Error ? cause.message : "Unable to refresh the subscription"));
  }

  const canManageStaff = user?.role === "SACCO_ADMIN";

  async function refreshStaff() {
    const [roster, invites] = await Promise.all([
      api.staff(saccoId),
      canManageStaff
        ? api.staffInvites(saccoId)
        : Promise.resolve({ generatedAt: new Date().toISOString(), total: 0, invites: [] } as StaffInviteListResponse)
    ]);
    setStaffList(roster.members);
    setStaffInvites(invites.invites);
  }

  async function handleStaffInvite(event: React.FormEvent) {
    event.preventDefault();
    await sendStaffInvite();
  }

  async function sendStaffInvite() {
    setStaffError(null); setSuccess(null); setInviteBusy(true);
    try {
      const created = await api.createStaffInvite(saccoId, {
        role: inviteDraft.role,
        phone: inviteDraft.phone,
        displayName: inviteDraft.displayName,
        ...(inviteDraft.role === "DRIVER" || inviteDraft.role === "RELIEF_DRIVER" ? { licenseNo: inviteDraft.licenseNo } : {})
      });
      setIssuedInvite(created);
      setInviteCopied(false);
      setInviteDraft({ role: inviteDraft.role, phone: "", displayName: "", licenseNo: "" });
      await refreshStaff();
      setSuccess(created.invitationUrl
        ? "SMS is unavailable. A private activation link is ready below; share it only with this staff member."
        : "Invite queued for SMS delivery.");
    } catch (cause) {
      if (handleStepUpRequired(cause, "staff.manage", () => sendStaffInvite())) return;
      setStaffError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to create the staff invite");
    } finally {
      setInviteBusy(false);
    }
  }

  async function copyStaffInviteLink() {
    const url = issuedInvite?.invitationUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setInviteCopied(true);
      setSuccess("Private activation link copied. Send it only to the invited staff member.");
    } catch {
      setInviteCopied(false);
      setSuccess("Copy was unavailable. Select the activation link above and copy it privately.");
    }
  }

  async function revokeStaffInvite(invite: StaffInviteSummary) {
    setStaffError(null); setSuccess(null);
    try {
      await api.revokeStaffInvite(saccoId, invite.id);
      if (issuedInvite?.id === invite.id) setIssuedInvite(null);
      await refreshStaff();
      setSuccess(`Invite for ${invite.displayName} revoked.`);
    } catch (cause) {
      if (handleStepUpRequired(cause, "staff.manage", () => revokeStaffInvite(invite))) return;
      setStaffError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to revoke the invite");
    }
  }

  function changeStaffStatus(member: StaffMemberRow, status: "ACTIVE" | "SUSPENDED" | "REMOVED") {
    if (status === "REMOVED" && !window.confirm(`Remove ${member.displayName} from this SACCO? Their active sessions will be signed out.`)) return;
    void applyStaffStatus(member, status);
  }

  async function applyStaffStatus(member: StaffMemberRow, status: "ACTIVE" | "SUSPENDED" | "REMOVED") {
    setStaffError(null); setSuccess(null); setLoading(true);
    try {
      await api.updateStaffStatus(saccoId, member.userId, status);
      await refreshStaff();
      setSuccess(status === "ACTIVE" ? `${member.displayName} reinstated.` : status === "SUSPENDED" ? `${member.displayName} suspended.` : `${member.displayName} removed from this SACCO.`);
    } catch (cause) {
      if (handleStepUpRequired(cause, "staff.manage", () => applyStaffStatus(member, status))) return;
      setStaffError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to change this membership");
    } finally {
      setLoading(false);
    }
  }

  async function assignDriver(event: React.FormEvent) {
    event.preventDefault();
    setStaffError(null); setSuccess(null); setLoading(true);
    try {
      await api.assignDriver(saccoId, assignmentDraft.vehicleId, assignmentDraft.driverId);
      const driverName = staffList.find(member => member.driver?.id === assignmentDraft.driverId)?.displayName;
      const vehicle = resources.vehicles.find(item => item.id === assignmentDraft.vehicleId);
      setAssignmentDraft({ driverId: "", vehicleId: "" });
      await loadWorkspace(saccoId);
      setSuccess(`${driverName ?? "Driver"} assigned to ${vehicle?.fleetNumber ?? "the vehicle"}.`);
    } catch (cause) {
      setStaffError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to assign the driver");
    } finally {
      setLoading(false);
    }
  }

  async function recordService(event: React.FormEvent) {
    event.preventDefault();
    if (!serviceDraft.vehicleId || !serviceDraft.description.trim()) return;
    setError(null); setSuccess(null); setLoading(true);
    try {
      const costMinor = serviceDraft.cost.trim() ? Math.round(Number(serviceDraft.cost.replace(/[,\s]/g, "")) * 100) : undefined;
      const odometerKm = serviceDraft.odometer.trim() ? Math.round(Number(serviceDraft.odometer.replace(/[,\s]/g, ""))) : undefined;
      const nextServiceKm = serviceDraft.nextServiceKm.trim() ? Math.round(Number(serviceDraft.nextServiceKm.replace(/[,\s]/g, ""))) : undefined;
      if (costMinor !== undefined && !Number.isFinite(costMinor)) throw new Error("Enter the service cost in shillings, for example 12500.");
      if (odometerKm !== undefined && !Number.isFinite(odometerKm)) throw new Error("Enter the odometer in kilometres, for example 125400.");
      if (nextServiceKm !== undefined && !Number.isFinite(nextServiceKm)) throw new Error("Enter the next service odometer in kilometres.");
      await api.recordVehicleService(saccoId, serviceDraft.vehicleId, {
        type: serviceDraft.type as "SERVICE" | "REPAIR" | "TYRES" | "INSURANCE" | "INSPECTION" | "OTHER",
        description: serviceDraft.description.trim(),
        ...(costMinor !== undefined ? { costMinor } : {}),
        ...(odometerKm !== undefined ? { odometerKm } : {}),
        ...(serviceDraft.servicedAt ? { servicedAt: new Date(serviceDraft.servicedAt).toISOString() } : {}),
        ...(nextServiceKm !== undefined ? { nextServiceKm } : {})
      });
      setServiceDraft({ vehicleId: serviceDraft.vehicleId, type: "SERVICE", description: "", cost: "", odometer: "", servicedAt: "", nextServiceKm: "" });
      setMaintenanceVersion(value => value + 1);
      setSuccess("Service record saved to the vehicle history.");
    } catch (cause) {
      setError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to save the service record");
    } finally {
      setLoading(false);
    }
  }

  async function unassignDriver(vehicleId: string, driverId: string) {
    setStaffError(null); setSuccess(null);
    try {
      await api.unassignDriver(saccoId, vehicleId, driverId);
      await loadWorkspace(saccoId);
      setSuccess("Driver assignment removed.");
    } catch (cause) {
      setStaffError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to remove the assignment");
    }
  }

  async function checkInviteCode(event: React.FormEvent) {
    event.preventDefault();
    setInviteActivationError(null); setInviteActivationBusy(true); setInvitePreview(null);
    try {
      setInvitePreview(await api.previewStaffInvite(inviteActivation.token));
    } catch (cause) {
      setInviteActivationError(authErrorMessage(cause, "That invitation code could not be checked. Check it and try again."));
    } finally {
      setInviteActivationBusy(false);
    }
  }

  async function activateStaffInvite(event: React.FormEvent) {
    event.preventDefault();
    setInviteActivationError(null); setInviteActivationBusy(true);
    try {
      const result = await api.acceptStaffInvite({ token: inviteActivation.token, password: inviteActivation.password });
      if (!["SACCO_ADMIN", "DISPATCHER"].includes(result.user.role)) {
        setInviteActivationError(`Your ${result.user.role.replace("_", " ").toLowerCase()} account is active. Sign in from the Matatu crew app with this phone number and the password you just set.`);
        setInvitePreview(null);
        setInviteActivation({ token: "", password: "" });
        return;
      }
      startSession(api, SESSION_KEY, result);
      const profile = await api.me();
      setUser(profile);
      setPhone(profile.phone ?? "");
      setPassword("");
      setSaccoId(result.saccoId);
      setInvitePreview(null);
      setInviteActivation({ token: "", password: "" });
      await loadWorkspace(result.saccoId, profile.role);
    } catch (cause) {
      setInviteActivationError(authErrorMessage(cause, "We could not activate your account. Check the code and try again."));
    } finally {
      setInviteActivationBusy(false);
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
      if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
        setStepUp({ scope: "finance.disburse", needEnrollment: cause.code === "MFA_ENROLLMENT_REQUIRED", retry: () => handleReconcilePayout(payout, resolution) });
        setStepUpCode(""); setStepUpError(null);
        setError(cause.message);
      } else {
        setError(cause instanceof ApiClientError ? cause.message : "Unable to reconcile payout");
      }
    } finally {
      setReconcilingPayoutId(null);
    }
  }

  async function handleApprovePayout(payout: PayoutSummary) {
    setError(null); setSuccess(null); setReconcilingPayoutId(payout.id);
    try {
      const res = await api.approvePayout(saccoId, payout.id);
      await loadWorkspace(saccoId);
      setSuccess(res.message);
    } catch (cause) {
      if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
        setStepUp({ scope: "finance.disburse", needEnrollment: cause.code === "MFA_ENROLLMENT_REQUIRED", retry: () => handleApprovePayout(payout) });
        setStepUpCode(""); setStepUpError(null);
        setError(cause.message);
      } else {
        setError(cause instanceof ApiClientError ? cause.message : "Unable to approve payout");
      }
    } finally {
      setReconcilingPayoutId(null);
    }
  }

  async function saveMpesaAccount(event: React.FormEvent) {
    event.preventDefault();
    await persistMpesaAccount();
  }

  async function persistMpesaAccount() {
    setMpesaError(null); setMpesaNotice(null); setMpesaBusy(true);
    const draft = mpesaDraft;
    try {
      const saved = await api.saveSaccoMpesaSettings(saccoId, {
        environment: draft.environment,
        shortCode: draft.shortCode.trim(),
        shortCodeType: draft.shortCodeType,
        consumerKey: draft.consumerKey.trim(),
        consumerSecret: draft.consumerSecret.trim(),
        passkey: draft.passkey.trim(),
        ...(draft.initiatorName.trim() ? { initiatorName: draft.initiatorName.trim() } : {}),
        ...(draft.securityCredential.trim() ? { securityCredential: draft.securityCredential.trim() } : {})
      });
      setMpesaSummary(saved.summary);
      setMpesaDraft(current => ({ ...current, consumerKey: "", consumerSecret: "", passkey: "", securityCredential: "" }));
      setMpesaEditing(false);
      setMpesaNotice("M-Pesa account saved.");
    } catch (cause) {
      if (handleStepUpRequired(cause, "payments.credentials.manage", () => persistMpesaAccount())) return;
      setMpesaError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to save the M-Pesa account");
    } finally {
      setMpesaBusy(false);
    }
  }

  async function probeSaccoMpesa() {
    setMpesaError(null); setMpesaNotice(null); setMpesaBusy(true);
    try {
      const result = await api.probeSaccoMpesa(saccoId);
      setMpesaProbe(result);
      setMpesaSummary(await api.saccoMpesaSettings(saccoId));
    } catch (cause) {
      if (handleStepUpRequired(cause, "payments.credentials.manage", () => probeSaccoMpesa())) return;
      setMpesaError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to check the Daraja credentials");
    } finally {
      setMpesaBusy(false);
    }
  }

  async function registerC2bUrls() {
    setMpesaError(null); setMpesaNotice(null); setMpesaBusy(true);
    try {
      const result = await api.registerSaccoC2bUrls(saccoId);
      setMpesaNotice(`C2B URLs registered for short code ${result.shortCode}. ${result.description}`);
    } catch (cause) {
      if (handleStepUpRequired(cause, "payments.credentials.manage", () => registerC2bUrls())) return;
      setMpesaError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to register the C2B URLs");
    } finally {
      setMpesaBusy(false);
    }
  }

  async function disableSaccoMpesa() {
    if (!window.confirm("Disable M-Pesa for this SACCO? New payment requests are refused until it is reconfigured.")) return;
    setMpesaError(null); setMpesaNotice(null); setMpesaBusy(true);
    try {
      setMpesaSummary(await api.disableSaccoMpesa(saccoId));
      setMpesaNotice("M-Pesa is disabled for this SACCO. Existing settlements still complete.");
    } catch (cause) {
      if (handleStepUpRequired(cause, "payments.credentials.manage", () => disableSaccoMpesa())) return;
      setMpesaError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to disable M-Pesa");
    } finally {
      setMpesaBusy(false);
    }
  }

  async function refreshReconciliation(days = reconciliationDays) {
    setReconciliationError(null);
    try {
      setReconciliation(await api.saccoReconciliation(saccoId, days));
    } catch (cause) {
      setReconciliationError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to load the settlement statement");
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
  const subscriptionCoverage = subscription
    ? subscription.status === "ACTIVE"
      ? subscription.activeUntil ? `Paid until ${new Date(subscription.activeUntil).toLocaleDateString("en-KE", { dateStyle: "medium" })}` : "Granted by the platform"
      : subscription.status === "PENDING"
        ? "Awaiting M-Pesa confirmation"
        : subscription.status === "EXPIRED"
          ? "Expired — renew to restore Premium"
          : "Not active"
    : null;
  const authCopy = AUTH_COPY[authLanguage];
  const chooseAuthMode = (mode: AuthMode) => { setAuthMode(mode); setError(null); setAuthNotice(null); };
  if (!user || authMode === "admin-activate") return <main className="auth"><div className="auth-stack">
    <div className="auth-language" role="group" aria-label="Choose language">
          <button type="button" aria-pressed={authLanguage === "en"} onClick={() => setAuthLanguage("en")}>{authCopy.english}</button>
          <button type="button" aria-pressed={authLanguage === "sw"} onClick={() => setAuthLanguage("sw")}>{authCopy.kiswahili}</button>
    </div>
    {restoreState !== "idle" && <div className="restore-banner" role="alert"><Icon name="warn" size={15} /> You are still signed in on this device — Matatu OS just cannot be reached right now.<button type="button" disabled={restoreState === "retrying"} onClick={() => { setRestoreState("retrying"); void restoreProfile(); }}>{restoreState === "retrying" ? "Trying…" : "Try again"}</button></div>}
    {authMode === "login" && <form className="login auth-form" onSubmit={login} aria-labelledby="admin-login-title">
          <div className="mark">M</div><span className="kicker"><Icon name="bus" size={15} /> SACCO ADMIN</span>
          <h1 id="admin-login-title">{authCopy.loginTitle}</h1><p>{authCopy.intro}</p>
          {authNotice && <p className="auth-notice" role="status">{authNotice}</p>}
          <label><span className="field-label"><Icon name="phone" size={16} /> {authCopy.phone}</span><input type="tel" inputMode="tel" autoComplete="username" value={phone} onChange={event => setPhone(event.target.value)} required /></label>
          <label><span className="field-label"><Icon name="lock" size={16} /> {authCopy.password}</span><span className="password-row"><input type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required /><button type="button" className="peek" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}><Icon name={showPassword ? "eyeOff" : "eye"} size={18} /></button></span></label>
          {error && <b className="error" role="alert"><Icon name="warn" size={16} /> {error}</b>}
          <button className="auth-primary" disabled={loading}><Icon name="arrowRight" size={17} /> {loading ? authCopy.signingIn : authCopy.signIn}</button>
          <div className="auth-links"><button type="button" className="link" onClick={() => chooseAuthMode("forgot")}>{authCopy.forgot}</button><button type="button" className="link" onClick={() => chooseAuthMode("request")}>{authCopy.request}</button><button type="button" className="link" onClick={() => chooseAuthMode("activate")}>{authCopy.activate}</button></div>
    </form>}
    {authMode === "request" && <form className="login auth-form" onSubmit={requestAdminAccess} aria-labelledby="admin-request-title">
          <span className="kicker"><Icon name="users" size={16} /> SACCO ADMIN</span><h1 id="admin-request-title">{authCopy.requestTitle}</h1><p>{authCopy.requestIntro}</p>
          <label><span className="field-label"><Icon name="person" size={16} /> {authCopy.name}</span><input autoComplete="name" value={requestName} onChange={event => setRequestName(event.target.value)} required minLength={2} maxLength={80} /></label>
          <label><span className="field-label"><Icon name="phone" size={16} /> {authCopy.phone}</span><input type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={event => setPhone(event.target.value)} required /></label>
          <label><span className="field-label"><Icon name="person" size={16} /> {authCopy.email}</span><input type="email" autoComplete="email" value={requestEmail} onChange={event => setRequestEmail(event.target.value)} /></label>
          <label><span className="field-label"><Icon name="lock" size={16} /> {authCopy.newPassword}</span><input type="password" autoComplete="new-password" minLength={8} maxLength={128} value={requestPassword} onChange={event => setRequestPassword(event.target.value)} required /></label>
          <label><span className="field-label"><Icon name="lock" size={16} /> {authCopy.confirmPassword}</span><input type="password" autoComplete="new-password" minLength={8} maxLength={128} value={requestPasswordConfirm} onChange={event => setRequestPasswordConfirm(event.target.value)} required /></label>
          <label><span className="field-label"><Icon name="building" size={16} /> {authCopy.saccoName}</span><input value={requestSaccoName} onChange={event => setRequestSaccoName(event.target.value)} required minLength={2} maxLength={120} /></label>
          <label><span className="field-label"><Icon name="file" size={16} /> {authCopy.registration}</span><input value={requestSaccoRegistration} onChange={event => setRequestSaccoRegistration(event.target.value.toUpperCase())} required minLength={2} maxLength={40} /></label>
          {error && <b className="error" role="alert">{error}</b>}
          <button className="auth-primary" disabled={loading}>{loading ? "Sending…" : authCopy.sendRequest}</button>
          <button type="button" className="link auth-back" onClick={() => chooseAuthMode("login")}>{authCopy.back}</button>
    </form>}
    {authMode === "status" && <form className="login auth-form" onSubmit={checkAdminAccessStatus} aria-labelledby="admin-status-title">
          <span className="kicker"><Icon name="search" size={16} /> SACCO ADMIN</span><h1 id="admin-status-title">{authCopy.statusTitle}</h1>
          {authNotice && <p className="auth-notice" role="status">{authNotice}</p>}
          {requestCode && <div className="request-code-panel"><strong>{authCopy.codeHint}</strong><code>{requestCode}</code></div>}
          <label><span className="field-label"><Icon name="key" size={16} /> {authCopy.requestCode}</span><input autoComplete="one-time-code" value={requestCode} onChange={event => setRequestCode(event.target.value)} required /></label>
          <button className="auth-primary" disabled={loading || requestCode.length < 32}>{loading ? "Checking…" : authCopy.checkStatus}</button>
          {accessStatus && <div className="access-status" role="status"><strong>{accessStatus.saccoName}</strong><p>{accessStatus.status === "PENDING" ? authCopy.pending : accessStatus.status === "APPROVED" ? authCopy.approved : accessStatus.status === "REJECTED" ? authCopy.rejected : authCopy.activated}</p>{accessStatus.message && <p>{accessStatus.message}</p>}</div>}
          {error && <b className="error" role="alert">{error}</b>}
          <button type="button" className="link auth-back" onClick={() => chooseAuthMode("login")}>{authCopy.back}</button>
          <button type="button" className="link auth-back" onClick={() => chooseAuthMode("request")}>{authCopy.requestAnother}</button>
    </form>}
    {authMode === "admin-activate" && user && <form className="login auth-form" onSubmit={activateAdminAccount} aria-labelledby="admin-code-activation-title">
          <span className="kicker"><Icon name="ticket" size={16} /> SACCO ADMIN</span><h1 id="admin-code-activation-title">{authCopy.adminActivationTitle}</h1>
          <p>{authCopy.adminActivationIntro}</p><p className="auth-notice" role="status">Signed in as {user.displayName}</p>
          <label><span className="field-label"><Icon name="key" size={16} /> {authCopy.inviteCode}</span><input autoComplete="one-time-code" value={adminActivationCode} onChange={event => setAdminActivationCode(event.target.value.toUpperCase())} required /></label>
          {error && <b className="error" role="alert">{error}</b>}
          <button className="auth-primary" disabled={loading || !adminActivationCode.trim()}>{loading ? "Activating…" : authCopy.activateAccount}</button>
          <button type="button" className="link auth-back" onClick={signOut}>Sign out</button>
    </form>}
    {authMode === "forgot" && <form className="login auth-form" onSubmit={requestPasswordReset} aria-labelledby="password-reset-request-title">
          <span className="kicker"><Icon name="lock" size={16} /> SACCO ADMIN</span><h1 id="password-reset-request-title">{authCopy.forgotTitle}</h1><p>{authCopy.forgotIntro}</p>
          <label><span className="field-label"><Icon name="phone" size={16} /> {authCopy.phone}</span><input type="tel" inputMode="tel" autoComplete="username" value={phone} onChange={event => setPhone(event.target.value)} required /></label>
          {error && <b className="error" role="alert">{error}</b>}
          <button className="auth-primary" disabled={loading}>{loading ? "Sending…" : authCopy.sendCode}</button>
          <button type="button" className="link auth-back" onClick={() => chooseAuthMode("login")}>{authCopy.back}</button>
    </form>}
    {authMode === "reset" && <form className="login auth-form" onSubmit={confirmPasswordReset} aria-labelledby="password-reset-title">
          <span className="kicker"><Icon name="lock" size={16} /> SACCO ADMIN</span><h1 id="password-reset-title">{authCopy.resetTitle}</h1><p>{resetLinkMode ? authCopy.resetLinkIntro : authCopy.resetSent}</p>
          {authNotice && <p className="auth-notice" role="status">{authNotice}</p>}
          <label><span className="field-label"><Icon name="phone" size={16} /> {authCopy.phone}</span><input type="tel" inputMode="tel" autoComplete="username" value={phone} onChange={event => setPhone(event.target.value)} required /></label>
          {!resetLinkMode && <label><span className="field-label"><Icon name="key" size={16} /> {authCopy.resetCode}</span><input autoComplete="one-time-code" value={resetCode} onChange={event => setResetCode(event.target.value.toUpperCase())} required /></label>}
          <label><span className="field-label"><Icon name="lock" size={16} /> {authCopy.newPassword}</span><input type="password" autoComplete="new-password" minLength={8} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} required /></label>
          {error && <b className="error" role="alert">{error}</b>}
          <button className="auth-primary" disabled={loading}>{loading ? "Updating…" : authCopy.changePassword}</button>
          <button type="button" className="link auth-back" onClick={() => chooseAuthMode("login")}>{authCopy.back}</button>
    </form>}
    {authMode === "activate" && <form className="login auth-form" onSubmit={invitePreview ? activateStaffInvite : checkInviteCode} aria-labelledby="admin-activation-title">
          <span className="kicker"><Icon name="ticket" size={16} /> SACCO ADMIN</span><h1 id="admin-activation-title">{authCopy.activationTitle}</h1><p>{authCopy.activationIntro}</p>
          <label><span className="field-label"><Icon name="key" size={16} /> {authCopy.inviteCode}</span><input placeholder="Paste invitation code" autoComplete="one-time-code" value={inviteActivation.token} onChange={event => { setInviteActivation({ ...inviteActivation, token: event.target.value.toUpperCase() }); setInvitePreview(null); setInviteActivationError(null); }} required /></label>
          {invitePreview && <div className="access-status" role="status"><strong>{invitePreview.saccoName}</strong><p>{invitePreview.role === "SACCO_ADMIN" ? "SACCO Admin" : invitePreview.role.replaceAll("_", " ")} · {invitePreview.displayName}</p><p>{authCopy.phone}: {invitePreview.phoneMasked}</p></div>}
          {invitePreview && <label><span className="field-label"><Icon name="lock" size={16} /> {authCopy.newPassword}</span><input type="password" minLength={8} maxLength={128} autoComplete="new-password" value={inviteActivation.password} onChange={event => setInviteActivation({ ...inviteActivation, password: event.target.value })} required /></label>}
          {inviteActivationError && <b className="error" role="alert">{inviteActivationError}</b>}
          <button className="auth-primary" disabled={inviteActivationBusy || !inviteActivation.token.trim() || (invitePreview !== null && inviteActivation.password.length < 8)}><Icon name={invitePreview ? "check" : "search"} size={16} /> {inviteActivationBusy ? "Checking…" : invitePreview ? authCopy.activateAccount : authCopy.checkCode}</button>
          <button type="button" className="link auth-back" onClick={() => chooseAuthMode("login")}>{authCopy.back}</button>
    </form>}
    <InstallApp appName="Matatu OS SACCO Admin" compact />
  </div></main>;
  const liveTrips = resources.trips.filter(t => ["BOARDING", "IN_TRANSIT"].includes(t.status)).length;
  return <div className="shell">
    {saccoId.trim() && <AssistantDock saccoId={saccoId.trim()} client={api} subtitle="SACCO Admin assistant" suggestions={["What needs my attention?", "Payments to check", "Where are my buses?"]} />}
    <aside className={mobileNavOpen ? "sidebar open" : "sidebar"}>
      <div className="brand"><span className="mark mini">M</span><strong>{resources.sacco?.name ?? "SACCO OS"}</strong>{isPlanKnown && <span className={`pill plan ${currentPlan.toLowerCase()}`}>{currentPlan}</span>}</div>
      <button className="nav-toggle" aria-expanded={mobileNavOpen} aria-controls="admin-navigation" onClick={() => setMobileNavOpen(open => !open)}>Menu</button>
      <span className="kicker side">OPERATIONS</span>
      <nav id="admin-navigation" aria-label="Main navigation">
        {navigationItems.filter(({ id }) => ((id !== "finance" && id !== "mpesa" && id !== "refunds") || user.role === "SACCO_ADMIN") && !navIsLocked(id)).map(({ id, label, icon }) => <a key={id} href={`#${id}`} className={activeSection === id ? "selected" : ""} aria-current={activeSection === id ? "location" : undefined} onClick={() => { setActiveSection(id); setMobileNavOpen(false); }}><Icon name={icon} size={16} /> {label}</a>)}
      </nav>
      <footer><small>{user.displayName}</small><small>{user.role.replace("_", " ")}</small><button className="link" onClick={signOut}>Sign out</button></footer>
    </aside>
    <main className="main">
      <header className="topbar">
        <div className="page-title"><span className="kicker">SACCO WORKSPACE</span><h1>{resources.sacco?.name ?? "Select your SACCO"}</h1><p>{SECTION_LABELS[activeSection] ?? "Workspace"} · {new Date().toLocaleDateString("en-KE", { dateStyle: "long" })}</p></div>
        <div className="topbar-tools">
          <label className="workspace-field"><span className="sr-only">SACCO ID</span><input aria-label="SACCO ID" placeholder="SACCO ID" value={saccoId} onChange={event => setSaccoId(event.target.value)} /></label>
          <label className="global-search"><span aria-hidden="true"><Icon name="search" size={16} /></span><input ref={searchInput} aria-label="Search vehicles, routes, and trips" placeholder="Search vehicles, routes, trips" value={searchTerm} onChange={event => setSearchTerm(event.target.value)} /><kbd>Ctrl K</kbd></label>
          <div className="notification-wrap"><button className="icon-button" aria-label={`Open alerts (${alertBadgeCount} needing action)`} aria-expanded={notificationsOpen} onClick={() => setNotificationsOpen(open => !open)}><Icon name="bell" size={18} />{alertBadgeCount > 0 ? <b>{alertBadgeCount}</b> : null}</button>{notificationsOpen && <div className="notification-popover" role="status"><strong>Alerts needing attention ({alertBadgeCount})</strong>{topAlerts.length ? <ul>{topAlerts.map(alert => <li key={alert.id}><small className={`alert-severity ${alert.severity.toLowerCase()}`}>{alert.severity}</small><br /><strong>{alert.title}</strong><br />{alert.detail}<br /><a href={`#${alert.actionTarget}`} onClick={() => setNotificationsOpen(false)}>{alert.actionLabel}</a></li>)}</ul> : <p>No alerts right now.</p>}<small>Open incidents: {openIncidentCount}</small></div>}</div>
          <div className="profile-chip"><span className="avatar">{user.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{user.displayName}</strong><small>{user.role.replace("_", " ")}</small></div></div>
          <button className="refresh-button" onClick={() => void loadWorkspace(saccoId)} disabled={!saccoId.trim() || loading}>{loading ? "Loading…" : "Load workspace"}</button>
        </div>
      </header>
      {error && <div className="notice error" role="alert">{error}</div>}
      {success && <div className="notice success" role="status">{success}</div>}
      {workspaceWarnings.map(warning => <div className="notice error" role="alert" key={warning}>{warning}</div>)}
      {stepUp && (
        <form className={`step-up-card ${stepUp.needEnrollment ? "warn" : ""}`} onSubmit={confirmStepUp}>
          <strong>Authenticator confirmation required</strong>
          <p>{stepUp.needEnrollment ? `Enroll an authenticator app under Settings & help before you can ${STEP_UP_PURPOSE[stepUp.scope]}.` : `Enter the current 6-digit code from your authenticator app — or one saved recovery code — to ${STEP_UP_PURPOSE[stepUp.scope]}. Each confirmation is single-use and expires in 5 minutes.`}</p>
          {!stepUp.needEnrollment && <label>Authenticator or recovery code<input autoComplete="one-time-code" maxLength={12} placeholder="6-digit code or XXXX-XXXX" value={stepUpCode} onChange={event => setStepUpCode(event.target.value.toUpperCase().replace(/[^0-9A-Z-]/g, "").slice(0, 12))} autoFocus required /></label>}
          {stepUpError && <p className="error" role="alert">{stepUpError}</p>}
          <div className="step-up-actions">
            <button disabled={stepUpBusy || (!stepUp.needEnrollment && stepUpCode.trim().length < 6)}>{stepUpBusy ? "Confirming…" : stepUp.needEnrollment ? "Open security settings" : "Confirm and continue"}</button>
            <button type="button" className="secondary" onClick={() => { setStepUp(null); setStepUpCode(""); setStepUpError(null); }}>Cancel</button>
          </div>
          {!stepUp.needEnrollment && <small>A recovery code is accepted once and is marked as used.</small>}
        </form>
      )}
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
      <div className="page-body">
      <Pages active={activeSection}>
      <section id="overview" className={workspaceLoaded ? "dashboard-section" : "dashboard-section loading-hidden"}><section className="stats"><Stat label="Active vehicles" value={resources.vehicles.filter(v => v.active).length} total={resources.vehicles.length} ratio={resources.vehicles.length ? resources.vehicles.filter(v => v.active).length / resources.vehicles.length : null} /><Stat label="Network routes" value={resources.routes.filter(r => r.active).length} total={resources.routes.length} ratio={resources.routes.length ? resources.routes.filter(r => r.active).length / resources.routes.length : null} /><Stat label="Live trips" value={liveTrips} total={resources.trips.length} ratio={resources.trips.length ? liveTrips / resources.trips.length : null} /><Stat label="Fleet capacity" value={resources.vehicles.reduce((sum, v) => sum + v.capacity, 0)} total={null} note="Total seats across the registered fleet" /></section><section className="columns"><article className="card"><div className="card-head"><div><span className="kicker">FLEET REGISTER</span><h2>Vehicles</h2></div><span className="count">{visibleVehicles.length}</span></div>{visibleVehicles.length ? <div className="rows">{visibleVehicles.slice(0, 8).map(v => <div className="row" key={v.id}><span className="vehicle-icon"><Icon name="bus" size={18} /></span><div><strong>{v.fleetNumber}</strong><small>{v.plateNumber} · {v.capacity} seats</small></div><i className={v.active ? "on" : "off"}>{v.active ? "Operational" : "Inactive"}</i></div>)}</div> : <Empty text={query ? "No vehicles match this search." : "No vehicles registered for this SACCO."} />}</article><article className="card"><div className="card-head"><div><span className="kicker">OPERATIONS</span><h2>Trips</h2></div><span className="count">{visibleTrips.length}</span></div>{visibleTrips.length ? <div className="rows">{visibleTrips.slice(0, 8).map(t => <div className="row" key={t.id}><span className="trip-time">{new Date(t.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><div><strong>{t.status.replace("_", " ")}</strong><small>{resources.vehicles.find(v => v.id === t.vehicleId)?.plateNumber ?? `Vehicle ${t.vehicleId.slice(0, 8)}`} · {resources.vehicles.flatMap(v => v.assignments ?? []).find(a => a.driverId === t.driverId)?.driver.user.displayName ?? "Unassigned driver"}</small></div><i className={t.status === "IN_TRANSIT" ? "on" : "neutral"}>{t.status === "IN_TRANSIT" ? "In progress" : "Scheduled"}</i></div>)}</div> : <Empty text={query ? "No trips match this search." : "No trips scheduled for this workspace."} />}</article></section>{isPlanKnown && <section className="card plan-summary" aria-label="Subscription plan"><div className="card-head"><div><span className="kicker">SUBSCRIPTION</span><h2>{currentPlan === "PREMIUM" ? "Premium plan" : "Basic plan"}</h2></div><span className={`pill plan ${currentPlan.toLowerCase()}`}>{currentPlan}</span></div>{lockedPremiumFeatures.length ? <><p className="muted">Your workspace is on the Basic plan. Daily operations — fleet, routes, trips, dispatch, M-Pesa collections and safety reports — stay fully available. These Premium modules are waiting when you upgrade:</p><ul className="plan-features">{lockedPremiumFeatures.map(feature => <li key={feature}><span className="lock-icon" aria-hidden="true">🔒</span>{FEATURE_LABELS[feature]}</li>)}</ul></> : <p className="muted">All Premium modules are active: {Object.values(PREMIUM_SECTIONS).filter((feature, index, all) => all.indexOf(feature) === index).map(feature => FEATURE_LABELS[feature]).join(", ")}.</p>}{canManageSubscription && subscription && <div className="subscription-panel"><div className="subscription-metrics"><div><span className="kicker">MONTHLY PREMIUM</span><strong>{formatMinor(subscription.priceMinor, subscription.currency)}</strong><small>30 days · priced on {subscription.peakVehicles} peak vehicle{subscription.peakVehicles === 1 ? "" : "s"} in the last 30 days ({subscription.activeVehicles} active now)</small></div><div><span className="kicker">COVERAGE</span><strong>{subscriptionCoverage}</strong><small>{subscription.grandfathered ? "Premium was granted by a platform administrator; there is no billing term to renew." : "Premium renews one month at a time. Paying before expiry adds the new month to the end."}</small></div></div><div className="table-scroll"><table className="data-table subscription-tiers"><thead><tr><th>Peak fleet size</th><th>Monthly price</th></tr></thead><tbody>{subscription.tiers.map(tier => <tr key={tier.label} className={subscription.priceMinor === tier.amountMinor ? "current-tier" : ""}><td>{tier.label}{subscription.priceMinor === tier.amountMinor ? " · your price" : ""}</td><td>{formatMinor(tier.amountMinor, subscription.currency)}</td></tr>)}</tbody></table></div>{subscription.pending ? <div className="subscription-pending"><p><strong>Waiting for M-Pesa.</strong> Confirm the {formatMinor(subscription.pending.amountMinor, subscription.currency)} request on the phone that received the prompt. This card updates automatically.</p><button type="button" className="secondary" onClick={refreshSubscription}>Check status</button></div> : subscription.mpesaReady ? <form className="manage-form" onSubmit={startSubscriptionPayment}><label>M-Pesa phone number<input required inputMode="tel" autoComplete="tel" placeholder="07XX XXX XXX" value={subscriptionPhone} onChange={event => setSubscriptionPhone(event.target.value)} /></label><button disabled={subscriptionBusy || !subscriptionPhone.trim()}>{subscriptionBusy ? "Sending request…" : `Pay ${formatMinor(subscription.priceMinor, subscription.currency)} with M-Pesa`}</button></form> : <p className="muted">M-Pesa collection for subscriptions is not enabled on this deployment yet. A platform administrator can enable Premium for this SACCO directly.</p>}{subscriptionNotice && <p className="notice success" role="status">{subscriptionNotice}</p>}{subscriptionError && <p className="error" role="alert">{subscriptionError}</p>}{subscription.orders.length > 0 && <details className="subscription-history"><summary>Payment history ({subscription.orders.length})</summary><div className="table-scroll"><table className="data-table"><thead><tr><th>Date</th><th>Method</th><th>Vehicles</th><th>Amount</th><th>Status</th></tr></thead><tbody>{subscription.orders.map(order => <tr key={order.id}><td>{new Date(order.createdAt).toLocaleDateString("en-KE", { dateStyle: "medium" })}</td><td>{order.source === "MPESA" ? "M-Pesa" : "Platform grant"}</td><td>{order.vehiclePeak}</td><td>{formatMinor(order.amountMinor, order.currency)}</td><td>{order.status.toLowerCase()}{order.failureReason ? ` · ${order.failureReason}` : ""}</td></tr>)}</tbody></table></div></details>}</div>}</section>}</section>
      <section id="intelligence" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Operations intelligence">
        <div className="card-head">
          <div><span className="kicker">LIVE OPERATIONS INTELLIGENCE</span><h2>Today at a glance</h2></div>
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
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">ATTENTION QUEUE</span><h2>Alerts ({operationsAlerts?.counts.total ?? 0})</h2></div></div>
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
      <section id="fleet" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">FLEET REGISTER</span><h2>Add a vehicle</h2></div></div><form className="manage-form" onSubmit={createVehicle}><label>Fleet number<input required value={vehicleDraft.fleetNumber} onChange={event => setVehicleDraft({ ...vehicleDraft, fleetNumber: event.target.value })} /></label><label>Number plate<input required value={vehicleDraft.plateNumber} onChange={event => setVehicleDraft({ ...vehicleDraft, plateNumber: event.target.value })} /></label><label>Vehicle class<select value={vehicleDraft.vehicleClass} onChange={event => { const vClass = event.target.value; const defaultCap = vClass === "SHUTTLE" ? "8" : vClass === "FOURTEEN_SEATER" ? "14" : vClass === "MINIBUS" ? "33" : "62"; setVehicleDraft({ ...vehicleDraft, vehicleClass: vClass, capacity: defaultCap }); }}><option value="FOURTEEN_SEATER">14-Seater Standard Matatu (Nissan/Toyota HiAce)</option><option value="MINIBUS">25-33 Seater Minibus (Rosa/Coaster/FRR)</option><option value="BUS">40-67 Seater Coach / Bus (Scania/Isuzu FSR/Hino)</option><option value="SHUTTLE">7-10 Seater Executive Shuttle (Noah/Voxy/Alphard)</option></select></label><label>Model / Body type<input placeholder="e.g. Isuzu FRR 33-seater" value={vehicleDraft.modelName} onChange={event => setVehicleDraft({ ...vehicleDraft, modelName: event.target.value })} /></label><label>Seat capacity<input required type="number" min="1" max="120" value={vehicleDraft.capacity} onChange={event => setVehicleDraft({ ...vehicleDraft, capacity: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add vehicle</button></form><div className="rows">{resources.vehicles.map(vehicle => <div className="row" key={vehicle.id}><span className="vehicle-icon"><Icon name="bus" size={18} /></span><div><strong>{vehicle.fleetNumber}</strong><small>{vehicle.plateNumber} · {vehicle.capacity} seats ({vehicle.vehicleClass?.replace("_", " ") ?? "Transit"}{vehicle.modelName ? ` · ${vehicle.modelName}` : ""})</small></div><span>{vehicle.assignments?.map(assignment => assignment.driver.user.displayName).join(", ") || "No driver assigned"}</span></div>)}</div></section>
      <section id="fleetcare" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Fleet care">
        <div className="card-head">
          <div><span className="kicker">FLEET CARE</span><h2>Checks, defects &amp; maintenance</h2></div>
          <button type="button" className="text-button" disabled={loading || !workspaceLoaded} onClick={() => setMaintenanceVersion(value => value + 1)}>{maintenanceLoading ? "Refreshing…" : "Refresh"}</button>
        </div>
        {maintenance ? (
          <>
            <p className="muted">Crew record a pre-trip check before every trip. Any failed item or defect note is raised to the incident queue for a manager to review. Service costs are visible to managers only.</p>
            <div className="care-grid">
              {maintenance.vehicles.length ? maintenance.vehicles.map(vehicle => {
                const serviceDueKm = vehicle.serviceDueKm !== null && vehicle.odometerKm !== null ? vehicle.serviceDueKm - vehicle.odometerKm : null;
                return <div className="care-card" key={vehicle.id}>
                  <div className="care-card-head"><div><strong>{vehicle.fleetNumber}</strong><small>{vehicle.plateNumber}{vehicle.active ? "" : " · inactive"}</small></div><span className={`status-pill ${vehicle.openDefects ? "critical" : "completed"}`}>{vehicle.openDefects ? `${vehicle.openDefects} open defect${vehicle.openDefects === 1 ? "" : "s"}` : "No open defects"}</span></div>
                  <div className="care-metrics">
                    <div className="care-metric"><span>Odometer</span><strong>{vehicle.odometerKm !== null ? `${vehicle.odometerKm.toLocaleString("en-KE")} km` : "—"}</strong></div>
                    <div className="care-metric"><span>Last service</span><strong>{vehicle.lastServiceAt ? new Date(vehicle.lastServiceAt).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" }) : "Not recorded"}</strong></div>
                    <div className="care-metric"><span>Next service</span><strong>{vehicle.serviceDueAt ? new Date(vehicle.serviceDueAt).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" }) : vehicle.serviceDueKm !== null ? `${vehicle.serviceDueKm.toLocaleString("en-KE")} km` : "Not set"}</strong></div>
                  </div>
                  {serviceDueKm !== null && <p className={`care-due ${serviceDueKm <= 0 ? "overdue" : serviceDueKm <= 1000 ? "soon" : ""}`}>{serviceDueKm <= 0 ? `Service overdue by ${Math.abs(serviceDueKm).toLocaleString("en-KE")} km` : `${serviceDueKm.toLocaleString("en-KE")} km to next service`}</p>}
                </div>;
              }) : <Empty text="No vehicles are registered yet. Add one in the Fleet register above." />}
            </div>
            <div className="care-columns">
              <div className="care-list">
                <div className="care-list-head"><span className="kicker">OPEN DEFECTS</span><a href="#incidents">Review in incidents</a></div>
                {maintenance.openDefects.length ? maintenance.openDefects.map(defect => <div className="care-row" key={defect.id}>
                  <div><strong>{defect.fleetNumber ?? "Unassigned vehicle"} {defect.plateNumber ? `· ${defect.plateNumber}` : ""}</strong><small>{defect.description}</small><small>{new Date(defect.createdAt).toLocaleString("en-KE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></div>
                  <span className={`severity ${defect.severity.toLowerCase()}`}>{defect.severity}</span>
                </div>) : <p className="care-empty">No open defects. Crew checks that pass need no action.</p>}
              </div>
              <div className="care-list">
                <div className="care-list-head"><span className="kicker">RECENT PRE-TRIP CHECKS</span><span>{maintenance.recentChecks.length} of last 50</span></div>
                {maintenance.recentChecks.length ? maintenance.recentChecks.map(check => {
                  const failed = check.items.filter(item => !item.ok);
                  return <div className="care-row" key={check.id}>
                    <div><strong>{check.fleetNumber} · {check.reporterName}</strong><small>{check.tripRouteName ?? "Not linked to a trip"} · {failed.length ? `${failed.length} failed item${failed.length === 1 ? "" : "s"}` : "All items passed"}{check.defects ? " · defect noted" : ""}</small><small>{new Date(check.createdAt).toLocaleString("en-KE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></div>
                    <span className={`status-pill ${failed.length || check.incidentId ? "critical" : "completed"}`}>{check.incidentId ? "Reported" : failed.length ? "Failed" : "Passed"}</span>
                  </div>;
                }) : <p className="care-empty">No pre-trip checks recorded yet.</p>}
              </div>
            </div>
            {(canManageStaff || user?.role === "CREATOR") && <form className="care-form" onSubmit={recordService}>
              <div className="care-list-head"><span className="kicker">LOG SERVICE OR REPAIR</span><span>Recorded in the vehicle history</span></div>
              <div className="care-form-grid">
                <label>Vehicle<select required value={serviceDraft.vehicleId} onChange={event => setServiceDraft({ ...serviceDraft, vehicleId: event.target.value })}><option value="">Select vehicle…</option>{resources.vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.fleetNumber} · {vehicle.plateNumber}</option>)}</select></label>
                <label>Type<select value={serviceDraft.type} onChange={event => setServiceDraft({ ...serviceDraft, type: event.target.value })}><option value="SERVICE">Routine service</option><option value="REPAIR">Repair</option><option value="TYRES">Tyres</option><option value="INSURANCE">Insurance</option><option value="INSPECTION">Inspection</option><option value="OTHER">Other</option></select></label>
                <label>Cost (KES)<input inputMode="numeric" placeholder="e.g. 12500" value={serviceDraft.cost} onChange={event => setServiceDraft({ ...serviceDraft, cost: event.target.value })} /></label>
                <label>Odometer (km)<input inputMode="numeric" placeholder="e.g. 125400" value={serviceDraft.odometer} onChange={event => setServiceDraft({ ...serviceDraft, odometer: event.target.value })} /></label>
                <label>Serviced on<input type="date" value={serviceDraft.servicedAt} onChange={event => setServiceDraft({ ...serviceDraft, servicedAt: event.target.value })} /></label>
                <label>Next service (km)<input inputMode="numeric" placeholder="e.g. 130000" value={serviceDraft.nextServiceKm} onChange={event => setServiceDraft({ ...serviceDraft, nextServiceKm: event.target.value })} /></label>
              </div>
              <label className="care-description">What was done<textarea required rows={3} maxLength={500} placeholder="e.g. Replaced front brake pads and both front tyres; wheel alignment done." value={serviceDraft.description} onChange={event => setServiceDraft({ ...serviceDraft, description: event.target.value })} /></label>
              <button disabled={loading || !serviceDraft.vehicleId || !serviceDraft.description.trim()}>Save service record</button>
            </form>}
            <div className="care-history">
              <div className="care-list-head"><span className="kicker">SERVICE HISTORY</span><span>{maintenance.recentServices.length} recent record{maintenance.recentServices.length === 1 ? "" : "s"}</span></div>
              {maintenance.recentServices.length ? (
                <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Date</th><th scope="col">Vehicle</th><th scope="col">Type</th><th scope="col">Description</th><th scope="col">Odometer</th><th scope="col">Cost</th><th scope="col">Recorded by</th></tr></thead><tbody>
                  {maintenance.recentServices.map(record => <tr key={record.id}>
                    <td>{new Date(record.servicedAt).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" })}</td>
                    <td>{record.fleetNumber} <span className="muted">{record.plateNumber}</span></td>
                    <td>{record.type.replace("_", " ").toLowerCase()}</td>
                    <td>{record.description}</td>
                    <td>{record.odometerKm !== null ? `${record.odometerKm.toLocaleString("en-KE")} km` : "—"}</td>
                    <td>{record.costMinor !== null ? formatMinor(record.costMinor, record.currency) : "—"}</td>
                    <td>{record.recordedByName ?? "—"}</td>
                  </tr>)}
                </tbody></table></div>
              ) : <p className="care-empty">No service records yet. Log the first service or repair above.</p>}
            </div>
          </>
        ) : maintenanceLoading ? <p className="muted">Loading fleet care…</p> : <Empty text="Fleet care is unavailable right now. Refresh to try again." />}
      </section>
      <section id="drivers" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Driver management">
        <div className="card-head"><div><span className="kicker">DRIVER MANAGEMENT</span><h2>Drivers{navIsLocked("drivers") ? "" : ` (${driversList.length})`}</h2></div><label className="global-search" style={{ maxWidth: 260 }}><span aria-hidden="true"><Icon name="search" size={16} /></span><input aria-label="Search drivers" placeholder="Filter drivers…" value={directoryQuery} onChange={event => setDirectoryQuery(event.target.value)} /></label></div>
        {navIsLocked("drivers") ? <p className="muted">The driver CRM directory is part of the Premium plan. Every driver — licence, status and vehicle assignment — is still listed in Team &amp; roster, where assignments are managed.</p> : visibleDrivers.length ? (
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
        <p className="muted">Vehicle assignments and driver suspension are managed from the Team &amp; roster section of this workspace.</p>
      </section>
      <section id="team" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Team and staff roster">
        <div className="card-head"><div><span className="kicker">TEAM &amp; ROSTER</span><h2>Staff ({staffList.length})</h2></div><span className="fresh">{staffInvites.length ? `${staffInvites.length} invite${staffInvites.length === 1 ? "" : "s"} pending` : "No pending invites"}</span></div>
        {staffError && <div className="notice error" role="alert">{staffError}</div>}
        {staffList.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Member</th><th scope="col">Phone</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Driver access</th>{canManageStaff && <th scope="col">Actions</th>}</tr></thead><tbody>
            {staffList.map(member => <tr key={member.userId}>
              <td><div className="profile-chip"><span className="avatar">{member.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{member.displayName}</strong>{member.isSelf && <small>You</small>}</div></div></td>
              <td>{member.phone}</td>
              <td><span className="badge">{member.role.replace(/_/g, " ")}</span></td>
              <td><span className={`status-pill ${member.membershipStatus === "ACTIVE" ? "completed" : member.membershipStatus === "SUSPENDED" ? "critical" : "scheduled"}`}>{member.membershipStatus.replace("_", " ")}</span></td>
              <td>{member.driver ? <div className="roster-driver"><code>{member.driver.licenseNo}</code>{member.driver.assignedVehicles.length ? <div className="roster-vehicles">{member.driver.assignedVehicles.map(vehicle => <span className="vehicle-chip" key={vehicle.id}>{vehicle.fleetNumber} ({vehicle.plateNumber}){canManageStaff && <button type="button" className="link" aria-label={`Unassign ${member.displayName} from ${vehicle.fleetNumber}`} onClick={() => void unassignDriver(vehicle.id, member.driver!.id)}>×</button>}</span>)}</div> : <small className="muted">No vehicle assigned</small>}</div> : <span className="muted">—</span>}</td>
              {canManageStaff && <td><div className="inline-actions">
                {!member.isSelf && member.membershipStatus === "ACTIVE" && <button type="button" className="action-button small" onClick={() => changeStaffStatus(member, "SUSPENDED")}>Suspend</button>}
                {!member.isSelf && member.membershipStatus !== "ACTIVE" && <button type="button" className="action-button small" onClick={() => changeStaffStatus(member, "ACTIVE")}>Reinstate</button>}
                {!member.isSelf && member.membershipStatus !== "REMOVED" && <button type="button" className="link" onClick={() => changeStaffStatus(member, "REMOVED")}>Remove</button>}
                {member.isSelf && <small className="muted">Managed by another admin</small>}
              </div></td>}
            </tr>)}
          </tbody></table></div>
        ) : <Empty text="No staff members are registered yet. Create the first invite below." />}

        {canManageStaff && <>
          <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">STAFF ACCESS</span><h2>Invite a staff member</h2></div></div>
          <form className="manage-form roster-invite-form" onSubmit={handleStaffInvite}>
            <label>Role<select value={inviteDraft.role} onChange={event => setInviteDraft({ ...inviteDraft, role: event.target.value as StaffRole })}><option value="DISPATCHER">Dispatcher</option><option value="CONDUCTOR">Conductor</option><option value="TURNBOY">Turnboy / loader</option><option value="INSPECTOR">Inspector / supervisor</option><option value="DRIVER">Driver</option><option value="RELIEF_DRIVER">Relief driver</option></select></label>
            <label>Full name<input required value={inviteDraft.displayName} onChange={event => setInviteDraft({ ...inviteDraft, displayName: event.target.value })} /></label>
            <label>Phone<input required placeholder="07xx xxx xxx" value={inviteDraft.phone} onChange={event => setInviteDraft({ ...inviteDraft, phone: event.target.value })} /></label>
            {(inviteDraft.role === "DRIVER" || inviteDraft.role === "RELIEF_DRIVER") && <label>Driving licence<input required value={inviteDraft.licenseNo} onChange={event => setInviteDraft({ ...inviteDraft, licenseNo: event.target.value })} /></label>}
            <button disabled={inviteBusy || !workspaceLoaded}>{inviteBusy ? "Creating…" : "Create invite"}</button>
          </form>
          <p className="muted">The invitation works once, expires after 7 days, and is bound to the phone number above. Staff activate it with a password of their choice. When SMS is unavailable, you receive a private link to share directly.</p>
          {issuedInvite && <div className="issued-invite">
            <strong>Invite for {issuedInvite.displayName} ({issuedInvite.role.replace("_", " ")})</strong>
            {issuedInvite.invitationUrl
              ? <>
                  <p>Send this private link only to {issuedInvite.displayName}. They can activate their account, then sign in to the Driver app.</p>
                  <input aria-label={`Activation link for ${issuedInvite.displayName}`} value={issuedInvite.invitationUrl} readOnly onFocus={event => event.currentTarget.select()} />
                  <button type="button" className="secondary" onClick={() => void copyStaffInviteLink()}>{inviteCopied ? "Copied" : "Copy private link"}</button>
                </>
              : <p>Invitation queued for SMS to {issuedInvite.phoneMasked}. Queueing does not guarantee delivery.</p>}
            <small>Expires {new Date(issuedInvite.expiresAt).toLocaleString("en-KE")}. The invitation token is stored only as a hash.</small>
          </div>}

          <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">PENDING</span><h2>Unused invites ({staffInvites.length})</h2></div></div>
          {staffInvites.length ? (
            <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Phone</th><th scope="col">Invited by</th><th scope="col">Expires</th><th scope="col">Action</th></tr></thead><tbody>
              {staffInvites.map(invite => <tr key={invite.id}>
                <td><strong>{invite.displayName}</strong></td>
                <td><span className="badge">{invite.role.replace(/_/g, " ")}</span></td>
                <td>{invite.phoneMasked}</td>
                <td>{invite.invitedByName ?? "—"}</td>
                <td>{new Date(invite.expiresAt).toLocaleDateString("en-KE", { dateStyle: "medium" })}</td>
                <td><button type="button" className="link" onClick={() => void revokeStaffInvite(invite)}>Revoke</button></td>
              </tr>)}
            </tbody></table></div>
          ) : <Empty text="No invites are waiting to be activated." />}

          <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">FLEET ROTATION</span><h2>Assign a driver to a vehicle</h2></div></div>
          <form className="manage-form roster-invite-form" onSubmit={assignDriver}>
            <label>Driver<select required value={assignmentDraft.driverId} onChange={event => setAssignmentDraft({ ...assignmentDraft, driverId: event.target.value })}><option value="">Select driver</option>{staffList.filter(member => member.driver && member.membershipStatus === "ACTIVE").map(member => <option key={member.driver!.id} value={member.driver!.id}>{member.displayName} · {member.driver!.licenseNo}</option>)}</select></label>
            <label>Vehicle<select required value={assignmentDraft.vehicleId} onChange={event => setAssignmentDraft({ ...assignmentDraft, vehicleId: event.target.value })}><option value="">Select vehicle</option>{resources.vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.fleetNumber} · {vehicle.plateNumber}</option>)}</select></label>
            <button disabled={loading || !assignmentDraft.driverId || !assignmentDraft.vehicleId}>Assign driver</button>
          </form>
        </>}
        {!canManageStaff && <p className="muted">Dispatchers can view the roster and vehicle assignments. Invites, suspensions and removals are handled by the SACCO administrator.</p>}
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
        <div className="card-head"><div><span className="kicker">DRIVER GPS REPORTS</span><h2>Buses on the map</h2></div><span className="fresh">{radarUpdatedAt ? `Checked ${new Date(radarUpdatedAt).toLocaleTimeString("en-KE")} · polls every 30s` : "GPS status unavailable"}</span></div>
        <Suspense fallback={<p role="status">Loading Leaflet map…</p>}>
          <LiveLeafletMap
            title="Live fleet map"
            items={mapItems}
            saccoId={resources.sacco?.id ?? ""}
            apiBaseUrl={apiBaseUrl}
            token={sessionToken(SESSION_KEY) ?? ""}
            emptyMessage="The map plots only boarding or in-transit trips whose driver is reporting GPS. Start the trip and keep the driver app open."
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
        ) : <Empty text={radarError ? "Fleet GPS data could not be loaded." : "No boarding or in-transit trip has reported GPS for this SACCO yet. Drivers share location only while in transit."} />}
      </section>
      <section id="trips" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">TRIP SCHEDULE</span><h2>Schedule a trip</h2></div></div><form className="manage-form" onSubmit={createTrip}><label>Route<select required value={tripDraft.routeId} onChange={event => setTripDraft({ ...tripDraft, routeId: event.target.value })}><option value="">Select route</option>{resources.routes.map(route => <option key={route.id} value={route.id}>{route.name}</option>)}</select></label><label>Vehicle<select required value={tripDraft.vehicleId} onChange={event => { const vehicleId = event.target.value; const vehicle = resources.vehicles.find(item => item.id === vehicleId); setTripDraft({ ...tripDraft, vehicleId, driverId: vehicle?.assignments?.[0]?.driverId ?? "" }); }}><option value="">Select vehicle</option>{resources.vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.fleetNumber} · {vehicle.plateNumber}</option>)}</select></label><label>Assigned driver<select required value={tripDraft.driverId} onChange={event => setTripDraft({ ...tripDraft, driverId: event.target.value })}><option value="">Select driver</option>{assignedDrivers.map(assignment => <option key={assignment.driverId} value={assignment.driverId}>{assignment.driver.user.displayName}</option>)}</select></label><label>Departure time<input required type="datetime-local" value={tripDraft.scheduledAt} onChange={event => setTripDraft({ ...tripDraft, scheduledAt: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId || assignedDrivers.length === 0}>Schedule trip</button></form><p className="muted">{assignedDrivers.length === 0 ? "Choose a vehicle with an assigned driver. Driver assignments are managed by your platform administrator." : "Only drivers already assigned to the selected vehicle can be scheduled."}</p></section>
      <section id="payments" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="M-Pesa payments">
        <div className="card-head"><div><span className="kicker">M-PESA PAYMENTS</span><h2>Payment transactions</h2></div><label className="global-search" style={{ maxWidth: 240 }}><span aria-hidden="true"><Icon name="search" size={16} /></span><input aria-label="Search payments" placeholder="Search reference, passenger…" value={directoryQuery} onChange={event => setDirectoryQuery(event.target.value)} /></label></div>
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
        <div className="card-head"><div><span className="kicker">FINANCIAL RECONCILIATION</span><h2>Money split</h2></div></div>
        <div className="stats">
          <Stat label="Owner payouts accrued (KES)" value={ledgerSummary ? (ledgerSummary.ownerPayoutMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} ratio={ledgerSummary && ledgerSummary.ownerPayoutMinor > 0 ? ledgerSummary.payoutsSettledMinor / ledgerSummary.ownerPayoutMinor : null} note="Confirmed settlement against owner share" />
          <Stat label="Payouts settled (KES)" value={ledgerSummary ? (ledgerSummary.payoutsSettledMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} note="B2C payouts confirmed with the provider" />
          <Stat label="SACCO revenue (KES)" value={ledgerSummary ? (ledgerSummary.saccoShareMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} note="Management share accrued to the SACCO" />
          <Stat label="Platform fees (KES)" value={ledgerSummary ? (ledgerSummary.platformFeeMinor / 100).toLocaleString("en-KE") : "Unavailable"} total={null} note="Platform share accrued from completed trips" />
        </div>
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">PAYOUT LIFECYCLE</span><h2>Recent Payouts</h2></div></div>
        {payoutsList.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Requested</th><th>Recipient</th><th>Type</th><th>Amount</th><th>Mode</th><th>Status</th><th>Action</th></tr></thead><tbody>{payoutsList.map(payout => <tr key={payout.id}>
            <td>{new Date(payout.requestedAt).toLocaleString("en-KE")}</td>
            <td>{payout.phone}</td>
            <td><span className="badge">{payout.accountType.replace(/_/g, " ")}</span></td>
            <td><strong>{payout.currency} {(payout.amountMinor / 100).toFixed(2)}</strong></td>
            <td>{payout.mode}</td>
            <td><span className="badge">{payout.status.replace(/_/g, " ")}</span>{payout.approvalRequired && !payout.approvedAt && payout.status === "PENDING" ? <><br /><small>Awaiting second approval</small></> : null}{payout.resultDescription ? <><br /><small>{payout.resultDescription}</small></> : null}</td>
            <td>{payout.approvalRequired && !payout.approvedAt && payout.status === "PENDING"
              ? <div className="inline-actions"><button type="button" disabled={reconcilingPayoutId === payout.id || payout.requestedById === user.id} title={payout.requestedById === user.id ? "A payout must be approved by a different administrator" : undefined} onClick={() => void handleApprovePayout(payout)}>Approve</button><button type="button" className="link" disabled={reconcilingPayoutId === payout.id} onClick={() => void handleReconcilePayout(payout, "FAILED")}>Mark failed</button></div>
              : ["PENDING", "RECONCILIATION_REQUIRED"].includes(payout.status)
                ? <div className="inline-actions"><button type="button" disabled={reconcilingPayoutId === payout.id} onClick={() => void handleReconcilePayout(payout, "PAID")}>Mark paid</button><button type="button" className="link" disabled={reconcilingPayoutId === payout.id} onClick={() => void handleReconcilePayout(payout, "FAILED")}>Mark failed</button></div>
                : <code>{payout.providerRef ?? "—"}</code>}</td>
          </tr>)}</tbody></table></div>
        ) : <Empty text="No payouts have been requested for this SACCO yet." />}
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">LEDGER HISTORY</span><h2>Money history</h2></div></div>
        {ledgerEntries.length ? (
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Date</th><th>Ref</th><th>Type</th><th>Amount</th></tr></thead><tbody>{ledgerEntries.map(e => <tr key={e.id}><td>{new Date(e.createdAt).toLocaleString("en-KE")}</td><td><code>{e.reference}</code></td><td><span className="badge">{e.accountType.replace(/_/g, " ")}</span></td><td><strong>{e.currency} {(e.amountMinor / 100).toFixed(2)}</strong></td></tr>)}</tbody></table></div>
        ) : <Empty text="No ledger disbursements recorded yet." />}
      </section>}
      {user.role === "SACCO_ADMIN" && <section id="mpesa" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="M-Pesa integration">
        <div className="card-head"><div><span className="kicker">M-PESA INTEGRATION</span><h2>Your Daraja account</h2></div><span className="fresh">{mpesaSummary ? `${mpesaSummary.state} · ${mpesaSummary.environment} · ${mpesaSummary.source}` : "Not loaded"}</span></div>
        {mpesaSummary?.source === "platform" ? <p className="notice">This workspace is still using the platform&apos;s development credentials. Save your own Daraja app so passenger payments settle into your short code.</p> : null}
        {mpesaSummary?.source === "none" ? <p className="notice">No M-Pesa account is configured for this SACCO. Passenger checkout stays unavailable until a Daraja app is saved below.</p> : null}
        {mpesaSummary?.state === "DISABLED" ? <p className="notice">M-Pesa is disabled for this SACCO. New STK and payout requests are refused until the account is saved again.</p> : null}
        {mpesaSummary ? <div className="stats">
          <Stat label="Short code" value={mpesaSummary.shortCode ?? "Not set"} total={null} note={mpesaSummary.shortCodeType === "TILL" ? "Buy Goods (Till)" : "PayBill"} />
          <Stat label="STK passkey" value={mpesaSummary.hasPasskey ? "Configured" : "Missing"} total={null} note="Required for passenger checkout" />
          <Stat label="Payout credentials" value={mpesaSummary.hasPayoutCredentials ? "Configured" : "Missing"} total={null} note="Required for B2C disbursements" />
          <Stat label="Last credential check" value={mpesaSummary.verifiedAt ? new Date(mpesaSummary.verifiedAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" }) : "Never"} total={null} note={mpesaSummary.verificationError ?? "Daraja OAuth self-check"} />
        </div> : null}
        {mpesaEditing ? <form className="manage-form" onSubmit={saveMpesaAccount}>
          <h3>Daraja credentials</h3>
          <p className="notice">Secrets are encrypted at rest and write-only: they are never displayed after saving. Changing them requires an authenticator step-up.</p>
          <label>Environment<select value={mpesaDraft.environment} onChange={event => setMpesaDraft({ ...mpesaDraft, environment: event.target.value as "sandbox" | "production" })}><option value="sandbox">Sandbox</option><option value="production">Production</option></select></label>
          <label>Short code<input required inputMode="numeric" pattern="\d{5,7}" placeholder="174379" value={mpesaDraft.shortCode} onChange={event => setMpesaDraft({ ...mpesaDraft, shortCode: event.target.value })} /></label>
          <label>Short code type<select value={mpesaDraft.shortCodeType} onChange={event => setMpesaDraft({ ...mpesaDraft, shortCodeType: event.target.value as MpesaShortCodeType })}><option value="PAYBILL">PayBill</option><option value="TILL">Buy Goods (Till)</option></select></label>
          <label>Consumer key<input required autoComplete="off" value={mpesaDraft.consumerKey} onChange={event => setMpesaDraft({ ...mpesaDraft, consumerKey: event.target.value })} /></label>
          <label>Consumer secret<input required type="password" autoComplete="new-password" value={mpesaDraft.consumerSecret} onChange={event => setMpesaDraft({ ...mpesaDraft, consumerSecret: event.target.value })} /></label>
          <label>Lipa na M-Pesa passkey<input required type="password" autoComplete="new-password" value={mpesaDraft.passkey} onChange={event => setMpesaDraft({ ...mpesaDraft, passkey: event.target.value })} /></label>
          <label>B2C initiator name (optional)<input autoComplete="off" placeholder="Payouts stay disabled without it" value={mpesaDraft.initiatorName} onChange={event => setMpesaDraft({ ...mpesaDraft, initiatorName: event.target.value })} /></label>
          <label>B2C security credential (optional)<input type="password" autoComplete="new-password" placeholder="Encrypted initiator password" value={mpesaDraft.securityCredential} onChange={event => setMpesaDraft({ ...mpesaDraft, securityCredential: event.target.value })} /></label>
          <div className="inline-actions"><button disabled={mpesaBusy || !saccoId}>{mpesaBusy ? "Saving…" : "Save M-Pesa account"}</button><button type="button" className="link" disabled={mpesaBusy} onClick={() => { setMpesaEditing(false); setMpesaError(null); setMpesaNotice(null); setMpesaDraft({ environment: "sandbox", shortCode: "", shortCodeType: "PAYBILL", consumerKey: "", consumerSecret: "", passkey: "", initiatorName: "", securityCredential: "" }); }}>Cancel</button></div>
        </form> : <div className="inline-actions" style={{ marginTop: "0.75rem" }}>
          <button type="button" disabled={mpesaBusy || !saccoId} onClick={() => { setMpesaEditing(true); setMpesaError(null); setMpesaNotice(null); }}>{mpesaSummary?.configured ? "Replace Daraja credentials" : "Add Daraja credentials"}</button>
          <span className="muted">Saved secrets stay hidden. Credentials are entered only when you replace them.</span>
        </div>}
        {mpesaError ? <p className="notice" role="alert">{mpesaError}</p> : null}
        {mpesaNotice ? <p className="notice" role="status">{mpesaNotice}</p> : null}
        <div className="inline-actions" style={{ marginTop: "0.75rem" }}>
          <button type="button" disabled={mpesaBusy || !mpesaSummary?.configured} onClick={() => void probeSaccoMpesa()}>Check credentials</button>
          <button type="button" disabled={mpesaBusy || mpesaSummary?.source !== "tenant"} onClick={() => void registerC2bUrls()}>Register C2B URLs</button>
          <button type="button" className="link" disabled={mpesaBusy || mpesaSummary?.source !== "tenant" || mpesaSummary?.state !== "ACTIVE"} onClick={() => void disableSaccoMpesa()}>Disable M-Pesa</button>
        </div>
        {mpesaProbe ? <p className="muted">{mpesaProbe.ok ? "Daraja accepted the credentials." : "Daraja did not accept the credentials."} {mpesaProbe.message}</p> : null}
        <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">DAILY SETTLEMENT</span><h2>Reconciliation statement</h2></div>
          <label className="global-search" style={{ maxWidth: 200 }}><select aria-label="Reconciliation window" value={reconciliationDays} onChange={event => { const days = Number(event.target.value); setReconciliationDays(days); void refreshReconciliation(days); }}><option value={7}>Last 7 days</option><option value={14}>Last 14 days</option><option value={30}>Last 30 days</option></select></label>
        </div>
        {reconciliationError ? <p className="notice" role="alert">{reconciliationError}</p> : null}
        {reconciliation ? <>
          <div className="stats">
            <Stat label="Verified collections (KES)" value={formatMinor(reconciliation.totals.verifiedMinor, reconciliation.totals.currency)} total={null} note={`${reconciliation.totals.verifiedCount} confirmed payments`} />
            <Stat label="Cash walk-ins (KES)" value={formatMinor(reconciliation.totals.cashMinor, reconciliation.totals.currency)} total={null} note="Counter collections" />
            <Stat label="Payouts paid (KES)" value={formatMinor(reconciliation.totals.payoutsPaidMinor, reconciliation.totals.currency)} total={null} note={`${formatMinor(reconciliation.totals.payoutsPendingMinor, reconciliation.totals.currency)} still pending`} />
            <Stat label="Open exceptions" value={reconciliation.reconciliation.openEvents.length} total={null} note={`${reconciliation.reconciliation.pendingPayouts.length} payouts awaiting settlement`} />
          </div>
          <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Date (EAT)</th><th scope="col">Collected</th><th scope="col">Pending</th><th scope="col">Failed</th><th scope="col">Refunded</th><th scope="col">Payouts paid</th><th scope="col">Payouts pending</th></tr></thead><tbody>
            {reconciliation.days.map(day => <tr key={day.date}><td>{day.date}</td><td><strong>{formatMinor(day.verifiedMinor, reconciliation.totals.currency)}</strong><br /><small className="muted">{day.verifiedCount} payments</small></td><td>{day.pendingCount}<br /><small className="muted">{formatMinor(day.pendingMinor, reconciliation.totals.currency)}</small></td><td>{day.failedCount}</td><td>{formatMinor(day.refundedMinor, reconciliation.totals.currency)}</td><td>{formatMinor(day.payoutsPaidMinor, reconciliation.totals.currency)}</td><td>{formatMinor(day.payoutsPendingMinor, reconciliation.totals.currency)}</td></tr>)}
          </tbody></table></div>
          <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">EXCEPTIONS</span><h2>Payments to check</h2></div><span className="count">{reconciliation.reconciliation.openEvents.length}</span></div>
          {reconciliation.reconciliation.openEvents.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Received</th><th scope="col">Provider</th><th scope="col">Type</th><th scope="col">Reference</th><th scope="col">Amount</th><th scope="col">Result</th><th scope="col">Reason</th></tr></thead><tbody>
            {reconciliation.reconciliation.openEvents.map(event => <tr key={event.id}>
              <td>{new Date(event.receivedAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td>
              <td><span className="badge">{event.provider.replace(/_/g, " ")}</span></td>
              <td>{event.eventType.replace(/_/g, " ")}</td>
              <td>{event.reference !== null ? <code>{String(event.reference)}</code> : "—"}</td>
              <td>{typeof event.amountMinor === "number" ? formatMinor(event.amountMinor, "KES") : event.amountKes !== null ? `${String(event.amountKes)} KES` : "—"}</td>
              <td>{event.resultCode !== null ? String(event.resultCode) : "—"}</td>
              <td>{event.reason !== null ? String(event.reason) : "—"}</td>
            </tr>)}
          </tbody></table></div> : <Empty text="No unmatched or ambiguous callbacks in this window." />}
          {reconciliation.reconciliation.pendingPayouts.length ? <>
            <div className="card-head" style={{ marginTop: "1.5rem" }}><div><span className="kicker">PAYOUT QUEUE</span><h2>Awaiting settlement</h2></div></div>
            <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Requested</th><th scope="col">Type</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">Approval</th></tr></thead><tbody>
              {reconciliation.reconciliation.pendingPayouts.map(payout => <tr key={payout.id}><td>{new Date(payout.requestedAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td><td><span className="badge">{payout.accountType.replace(/_/g, " ")}</span></td><td><strong>{payout.currency} {(payout.amountMinor / 100).toFixed(2)}</strong></td><td>{payout.status.replace(/_/g, " ")}</td><td>{payout.approvalRequired ? "Second admin required" : "Not required"}</td></tr>)}
            </tbody></table></div>
          </> : null}
        </> : <p className="muted">Settlement statement unavailable.</p>}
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
        {visibleTrips.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Departure</th><th scope="col">Route</th><th scope="col">Vehicle</th><th scope="col">Driver</th><th scope="col">Status</th><th scope="col">Actions</th></tr></thead><tbody>{visibleTrips.map(trip => <tr key={trip.id}><td>{new Date(trip.scheduledAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td><td>{resources.routes.find(route => route.id === trip.routeId)?.name ?? trip.routeId}</td><td>{resources.vehicles.find(vehicle => vehicle.id === trip.vehicleId)?.plateNumber ?? trip.vehicleId}</td><td>{resources.vehicles.flatMap(vehicle => vehicle.assignments ?? []).find(assignment => assignment.driverId === trip.driverId)?.driver.user.displayName ?? trip.driverId}</td><td><span className={`status-pill ${trip.status.toLowerCase()}`}>{trip.status.replace("_", " ")}</span></td><td><div className="inline-actions"><button type="button" className="action-button small" onClick={() => void viewManifest(trip.id)} disabled={manifestLoading}>Manifest</button>{["SCHEDULED", "BOARDING"].includes(trip.status) && <button type="button" className="action-button small danger" onClick={() => void cancelTrip(trip.id)} disabled={cancellingTripId === trip.id}>{cancellingTripId === trip.id ? "Cancelling…" : "Cancel trip"}</button>}</div></td></tr>)}</tbody></table></div> : <Empty text={query ? "No trips match this search." : "No trips have been scheduled."} />}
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
        <InstallApp appName="Matatu OS SACCO Admin" className="support-install" />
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
          <div className="support-card mfa-card" id="mfa">
            <strong>Two-factor authentication</strong>
            {mfaStatusError ? <p role="alert">{mfaStatusError}</p> : mfaStatus?.verified ? (
              <>
                <p>An authenticator app is enrolled. M-Pesa disbursements can require a fresh code when enforcement is enabled.</p>
                {mfaNotice && <p className="notice success" role="status">{mfaNotice}</p>}
                {recoveryCodes ? (
                  <div className="mfa-recovery">
                    <p>Store these single-use recovery codes somewhere safe. Each one works once if you lose your authenticator, and this is the only time they are shown.</p>
                    <ol className="mfa-recovery-codes">
                      {recoveryCodes.map((recoveryCode, index) => <li key={recoveryCode}><span>{index + 1}.</span><code>{recoveryCode}</code></li>)}
                    </ol>
                    <div className="mfa-form-actions">
                      <button type="button" onClick={() => void copyRecoveryCodes()}>{recoveryCopied ? "Copied" : "Copy all codes"}</button>
                      <button type="button" className="secondary" onClick={() => { setRecoveryCodes(null); setMfaNotice(null); }}>I have saved them</button>
                    </div>
                    {mfaIssue && <p className="error" role="alert">{mfaIssue}</p>}
                  </div>
                ) : (
                  <>
                    <p className="mfa-recovery-count">Recovery codes: <strong>{mfaStatus.recoveryCodes.remaining}</strong> of {mfaStatus.recoveryCodes.total} remaining{mfaStatus.recoveryCodes.remaining === 0 ? " — replace the set before you need it." : "."}</p>
                    {!removingMfa ? (
                      <div className="mfa-form-actions">
                        <button type="button" className="secondary" onClick={() => { setRemovingMfa(true); setMfaCode(""); setMfaIssue(null); }}>Remove authenticator</button>
                      </div>
                    ) : (
                      <form className="mfa-form" onSubmit={disableMfa}>
                        <label>Authenticator or recovery code<input autoComplete="one-time-code" maxLength={12} placeholder="6-digit code or XXXX-XXXX" value={mfaCode} onChange={event => setMfaCode(event.target.value.toUpperCase().replace(/[^0-9A-Z-]/g, "").slice(0, 12))} required /></label>
                        <small>Lost your authenticator? Enter one saved recovery code to switch MFA off, then enroll a new device.</small>
                        {mfaIssue && <p className="error" role="alert">{mfaIssue}</p>}
                        <div className="mfa-form-actions">
                          <button disabled={mfaBusy || mfaCode.trim().length < 6}>{mfaBusy ? "Removing…" : "Remove authenticator"}</button>
                          <button type="button" className="secondary" onClick={() => { setRemovingMfa(false); setMfaCode(""); setMfaIssue(null); }}>Keep it</button>
                        </div>
                      </form>
                    )}
                    <details className="mfa-regenerate">
                      <summary>Replace recovery codes</summary>
                      <p>Enter a current 6-digit authenticator code to issue a new set. The codes you have now stop working immediately.</p>
                      <form className="mfa-form" onSubmit={regenerateRecoveryCodes}>
                        <label>Current 6-digit code<input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={regenerateCode} onChange={event => setRegenerateCode(event.target.value.replace(/\D/g, ""))} required /></label>
                        {mfaIssue && <p className="error" role="alert">{mfaIssue}</p>}
                        <div className="mfa-form-actions">
                          <button disabled={mfaBusy || regenerateCode.length < 6}>{mfaBusy ? "Replacing…" : "Issue new codes"}</button>
                        </div>
                      </form>
                    </details>
                  </>
                )}
              </>
            ) : !mfaEnrollment ? (
              <>
                <p>{mfaStatus?.enrolled ? "Your previous enrollment was not completed. Restart setup to finish pairing your authenticator app." : "Pair an authenticator app so a stolen password alone cannot release M-Pesa payouts."}</p>
                {mfaNotice && <p className="notice success" role="status">{mfaNotice}</p>}
                <button type="button" onClick={() => void startMfaEnrollment()} disabled={mfaBusy}>{mfaBusy ? "Preparing…" : mfaStatus?.enrolled ? "Restart authenticator setup" : "Set up authenticator"}</button>
                {mfaIssue && <p className="error" role="alert">{mfaIssue}</p>}
              </>
            ) : (
              <>
                <p>Scan this code with Google Authenticator, Authy, or 1Password, then enter the 6-digit code it shows.</p>
                <div className="mfa-qr">
                  <QRCodeSVG value={mfaEnrollment.otpauthUri} size={172} level="M" marginSize={2} title="Authenticator enrollment QR code" />
                </div>
                <details className="mfa-manual">
                  <summary>Can't scan? Enter the key manually</summary>
                  <code className="mfa-secret">{formatSecret(mfaEnrollment.secret)}</code>
                  <p className="mfa-uri"><a href={mfaEnrollment.otpauthUri}>Open provisioning link</a></p>
                </details>
                <form className="mfa-form" onSubmit={confirmMfaEnrollment}>
                  <label>6-digit code<input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={mfaCode} onChange={event => setMfaCode(event.target.value.replace(/\D/g, ""))} required /></label>
                  {mfaIssue && <p className="error" role="alert">{mfaIssue}</p>}
                  <div className="mfa-form-actions">
                    <button disabled={mfaBusy || mfaCode.length < 6}>{mfaBusy ? "Verifying…" : "Verify & enable"}</button>
                    <button type="button" className="secondary" onClick={() => { setMfaEnrollment(null); setMfaCode(""); setMfaIssue(null); }}>Cancel</button>
                  </div>
                </form>
              </>
            )}
          </div>
        </div>
        <div className="help-list">
          <details><summary>Where do I check payments and collections?</summary><p>Open <strong>Payment transactions</strong> under M-Pesa payments. It shows verified collections, the M-Pesa versus walk-in cash split, pending amounts and every booking, M-Pesa receipt and status. As SACCO administrator, <strong>SACCO Split Ledger</strong>, <strong>Reconciliation statement</strong>, <strong>Recent Payouts</strong> and the <strong>Refund review queue</strong> below it show how money split, settled and what still needs follow-up. Only a server-confirmed Daraja callback counts as verified; an M-Pesa SMS alone is not proof.</p></details>
          <details><summary>Why can’t I see or edit some records?</summary><p>Every list is scoped to the SACCO loaded in the workspace and to your role. SACCO administrators manage staff, M-Pesa setup, the ledger, refunds and payouts; dispatchers can view the roster and operations but cannot invite, suspend or remove staff. Ledger entries, provider callbacks and audit history record what happened and are read-only — corrections happen through a refund, a reconciliation action or a new transaction, never by editing history. If a section is missing, confirm the selected SACCO and ask a platform administrator to review your membership.</p></details>
          <details><summary>Why is the fleet radar not on the map?</summary><p>The map plots a vehicle only while its trip is <strong>BOARDING</strong> or <strong>IN_TRANSIT</strong> and the assigned driver has reported GPS. Drivers share location only in transit, with browser location permission and the driver app open; conductors never report GPS. Check the Fresh GPS / Stale GPS / No GPS label on each radar card, confirm the driver has started the trip, and allow up to 30 seconds for the next refresh. No position is ever simulated.</p></details>
        </div>
      </section>
      </Pages>
      </div>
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
const STEP_UP_PURPOSE: Record<MfaScope, string> = {
  "finance.disburse": "release this payout",
  "payments.integration.probe": "run the M-Pesa credential check",
  "payments.credentials.manage": "change this SACCO's M-Pesa setup",
  "staff.manage": "change staff access",
  "platform.provision": "provision this SACCO",
  "billing.subscribe": "pay for Premium"
};

function formatSecret(secret: string) {
  return secret.match(/.{1,4}/g)?.join(" ") ?? secret;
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
