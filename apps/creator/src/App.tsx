import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { ApiClientError, MatatuApiClient, endSession, resumeSession, sessionToken, startSession } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { CreateSaccoResult, FleetRadarItem, MfaEnrollment, MfaScope, MfaStatus, MpesaProbeResult, PaymentsReadiness, PlatformOverview, RatingsResponse, RouteSummary, SaccoOperationsSummary, SaccoPlan, SaccoSummary, SubscriptionSummary, TripSummary, UserSummary, VehicleSummary } from "@matatu/shared-types";
import { Icon, InstallApp } from "@matatu/ui";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
const SESSION_KEY = "matatu_creator_session";
type DepthMode = "standard" | "enhanced";
type AdminSignupRequest = { id: string; displayName: string; phone: string; saccoName: string; registration: string; submittedAt: string };
class CreatorRequestError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "CreatorRequestError";
  }
}
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
async function creatorRequest<T>(path: string, method: "GET" | "POST" = "GET"): Promise<T> {
  const token = sessionToken(SESSION_KEY);
  if (!token) throw new Error("Your Creator session has expired. Sign in again.");
  const response = await fetch(`${apiBaseUrl}/api/v1/saccos/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
    ...(method === "POST" ? { body: "{}" } : {})
  });
  const payload = await response.json().catch(() => null) as { data?: T; error?: { code?: string; message?: string } } | null;
  if (!response.ok) throw new CreatorRequestError(payload?.error?.message ?? `Creator request failed (${response.status}).`, payload?.error?.code);
  if (!payload?.data) throw new Error("The server returned an invalid Creator response.");
  return payload.data;
}

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [user, setUser] = useState<UserSummary | null>(null);
  const [sacco, setSacco] = useState<SaccoSummary | null>(null);
  const [saccoId, setSaccoId] = useState(import.meta.env.VITE_SACCO_ID ?? "");
  const [vehicles, setVehicles] = useState<VehicleSummary[]>([]);
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  const [trips, setTrips] = useState<TripSummary[]>([]);
  const [saccoStats, setSaccoStats] = useState<SaccoOperationsSummary | null>(null);
  const [fleetRadar, setFleetRadar] = useState<FleetRadarItem[]>([]);
  const [ratings, setRatings] = useState<RatingsResponse | null>(null);
  const [overview, setOverview] = useState<PlatformOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [mapError, setMapError] = useState<string | null>(null);
  const [paymentsReadiness, setPaymentsReadiness] = useState<PaymentsReadiness | null>(null);
  const [paymentsStatus, setPaymentsStatus] = useState<"idle" | "loading" | "error">("idle");
  const [paymentsError, setPaymentsError] = useState<string | null>(null);
  const [mpesaProbe, setMpesaProbe] = useState<MpesaProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [apiStatus, setApiStatus] = useState("checking");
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
  const [saccoDraft, setSaccoDraft] = useState({ name: "", registration: "", plan: "BASIC" as SaccoPlan, adminName: "", adminPhone: "" });
  const [provisionBusy, setProvisionBusy] = useState(false);
  const [provisionError, setProvisionError] = useState<string | null>(null);
  const [provisionResult, setProvisionResult] = useState<CreateSaccoResult | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [adminSignupRequests, setAdminSignupRequests] = useState<AdminSignupRequest[]>([]);
  const [adminSignupLoading, setAdminSignupLoading] = useState(false);
  const [adminSignupError, setAdminSignupError] = useState<string | null>(null);
  const [adminSignupBusyId, setAdminSignupBusyId] = useState<string | null>(null);
  const [grantSaccoId, setGrantSaccoId] = useState("");
  const [grantNote, setGrantNote] = useState("");
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [grantResult, setGrantResult] = useState<SubscriptionSummary | null>(null);

  const isCreator = useMemo(() => user?.role === "CREATOR", [user]);

  useEffect(() => {
    if (!grantSaccoId && overview?.saccos.length) setGrantSaccoId(overview.saccos[0]?.id ?? "");
  }, [overview, grantSaccoId]);

  useEffect(() => {
    document.documentElement.dataset.depthMode = depthMode;
    localStorage.setItem("matatu-os-depth-mode", depthMode);
  }, [depthMode]);
  useEffect(() => { void api.health().then(() => setApiStatus("online")).catch(() => setApiStatus("offline")); }, []);
  useEffect(() => {
    if (!resumeSession(api, SESSION_KEY)) return;
    void api.me().then(profile => {
      if (profile.role !== "CREATOR") { signOut(); setError("Use a platform creator account to access this app."); return; }
      setUser(profile);
    }).catch(() => signOut());
  }, []);
  useEffect(() => { if (user && saccoId) void loadSacco(saccoId); }, [user]);
  useEffect(() => { if (user) void refreshOverview(); }, [user]);
  useEffect(() => { if (user) void refreshAdminSignupRequests(); }, [user]);
  useEffect(() => { if (user) void refreshPaymentsIntegration(); }, [user]);
  useEffect(() => { if (user) void refreshMfaStatus(); }, [user]);
  useEffect(() => {
    if (!user || !saccoId) return;
    let active = true;
    let loadingRadar = false;
    const refreshRadar = async () => {
      if (loadingRadar) return;
      loadingRadar = true;
      try {
        const latest = await api.fleetRadar(saccoId);
        if (active) { setFleetRadar(latest); setMapError(null); }
      } catch (cause) {
        if (active) setMapError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to refresh fleet GPS data");
      } finally {
        loadingRadar = false;
      }
    };
    const interval = window.setInterval(() => void refreshRadar(), 30_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [user, saccoId]);

  async function login(event: React.FormEvent) {
    event.preventDefault(); setLoading(true); setError(null);
    try {
      const result = await api.login(phone, password);
      if (result.user.role !== "CREATOR") throw new Error("Use a platform creator account to access this app.");
      startSession(api, SESSION_KEY, result); setUser(result.user);
    }
    catch (cause) { endSession(api, SESSION_KEY); setUser(null); setError(cause instanceof Error ? cause.message : "Unable to sign in"); }
    finally { setLoading(false); }
  }

  async function refreshOverview() {
    setOverviewLoading(true); setOverviewError(null);
    try {
      const data = await api.platformOverview();
      setOverview(data);
    } catch (cause) {
      setOverview(null);
      setOverviewError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to load the business portfolio");
    } finally {
      setOverviewLoading(false);
    }
  }

  async function refreshAdminSignupRequests() {
    setAdminSignupLoading(true); setAdminSignupError(null);
    try {
      const result = await creatorRequest<{ requests: AdminSignupRequest[] }>("admin-signup-requests");
      setAdminSignupRequests(result.requests);
    } catch (cause) {
      setAdminSignupError(cause instanceof Error ? cause.message : "Unable to load pending administrator requests.");
    } finally {
      setAdminSignupLoading(false);
    }
  }

  async function reviewAdminSignupRequest(request: AdminSignupRequest, approve: boolean) {
    const action = approve ? "admin-signup-approval" : "admin-signup-rejection";
    const path = `${encodeURIComponent(request.id)}/${action}`;
    setAdminSignupBusyId(request.id); setAdminSignupError(null);
    const run = async () => {
      await creatorRequest<{ sacco?: { id: string } }>(path, "POST");
      await refreshAdminSignupRequests();
      if (approve) await refreshOverview();
    };
    try {
      await run();
    } catch (cause) {
      handleStepUpRequired(cause, "platform.provision", run);
      setAdminSignupError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to review this request.");
    } finally {
      setAdminSignupBusyId(null);
    }
  }

  async function refreshPaymentsIntegration() {
    setPaymentsStatus("loading"); setPaymentsError(null);
    try {
      const data = await api.paymentsReadiness();
      setPaymentsReadiness(data);
      setPaymentsStatus("idle");
    } catch (cause) {
      setPaymentsReadiness(null);
      setPaymentsError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to load M-Pesa integration status");
      setPaymentsStatus("error");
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

  async function checkMpesaCredentials() {
    setProbing(true); setMpesaProbe(null); setProbeError(null);
    try {
      const result = await api.probeMpesaCredentials();
      setMpesaProbe(result);
      setStepUp(null);
    } catch (cause) {
      handleStepUpRequired(cause, "payments.integration.probe", checkMpesaCredentials);
      setProbeError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "The credential check could not reach the platform API");
    } finally {
      setProbing(false);
    }
  }

  function handleStepUpRequired(cause: unknown, scope: MfaScope, retry: () => Promise<void>) {
    const code = cause instanceof ApiClientError || cause instanceof CreatorRequestError ? cause.code : undefined;
    if (code === "MFA_ENROLLMENT_REQUIRED" || code === "MFA_STEP_UP_REQUIRED") {
      setStepUp({ scope, needEnrollment: code === "MFA_ENROLLMENT_REQUIRED", retry });
      setStepUpCode(""); setStepUpError(null);
    }
  }

  async function sendProvision(event: React.FormEvent) {
    event.preventDefault();
    await provisionSacco();
  }

  async function grantPremium(event: React.FormEvent) {
    event.preventDefault();
    const target = grantSaccoId.trim();
    if (!target) return;
    setGrantBusy(true); setGrantError(null); setGrantResult(null);
    const run = async () => {
      const result = await api.grantSubscription(target, { note: grantNote.trim() });
      setGrantResult(result.summary);
      setGrantNote("");
      await refreshOverview();
    };
    try {
      await run();
    } catch (cause) {
      if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
        handleStepUpRequired(cause, "platform.provision", run);
      }
      setGrantError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to grant Premium");
    } finally {
      setGrantBusy(false);
    }
  }

  async function provisionSacco() {
    setProvisionBusy(true); setProvisionError(null);
    try {
      const result = await api.createSacco({
        name: saccoDraft.name.trim(),
        registration: saccoDraft.registration.trim(),
        plan: saccoDraft.plan,
        admin: { phone: saccoDraft.adminPhone.trim(), displayName: saccoDraft.adminName.trim() }
      });
      setProvisionResult(result);
      setInviteCopied(false);
      setSaccoDraft({ name: "", registration: "", plan: "BASIC", adminName: "", adminPhone: "" });
      await refreshOverview();
    } catch (cause) {
      handleStepUpRequired(cause, "platform.provision", provisionSacco);
      setProvisionError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to create the SACCO");
    } finally {
      setProvisionBusy(false);
    }
  }

  async function copyInviteCode(code: string) {    try {
      await navigator.clipboard.writeText(code);
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 2500);
    } catch {
      setInviteCopied(false);
    }
  }

  async function loadSacco(id: string) {
    setError(null); setLoading(true);
    setFleetRadar([]); setMapError(null); setRatings(null);
    try {
      const [profile, vehicleList, routeList, tripList, summary] = await Promise.all([
        api.sacco(id),
        api.vehicles(id),
        api.routes(id),
        api.trips(id),
        api.saccoSummary(id).catch(() => null)
      ]);
      setSacco(profile); setVehicles(vehicleList); setRoutes(routeList); setTrips(tripList); setSaccoStats(summary); setSaccoId(id);
      const ratingsResult = await api.ratings(id).catch(() => null);
      setRatings(ratingsResult);
      try {
        setFleetRadar(await api.fleetRadar(id));
        setMapError(null);
      } catch (cause) {
        setFleetRadar([]);
        setMapError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to load fleet GPS data");
      }
    } catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to load SACCO workspace"); }
    finally { setLoading(false); }
  }

  function signOut() {
    endSession(api, SESSION_KEY);
    setUser(null); setSacco(null); setVehicles([]); setRoutes([]); setTrips([]); setSaccoStats(null); setFleetRadar([]); setMapError(null); setRatings(null); setOverview(null); setOverviewError(null); setPaymentsReadiness(null); setPaymentsStatus("idle"); setPaymentsError(null); setMpesaProbe(null); setProbeError(null); setProbing(false); setMfaStatus(null); setMfaStatusError(null); setMfaEnrollment(null); setMfaCode(""); setMfaBusy(false); setMfaIssue(null); setMfaNotice(null); setRemovingMfa(false); setStepUp(null); setStepUpCode(""); setStepUpBusy(false); setStepUpError(null); setProvisionBusy(false); setProvisionError(null); setProvisionResult(null); setInviteCopied(false); setAdminSignupRequests([]); setAdminSignupError(null); setAdminSignupBusyId(null);
  }

  if (!user) return <main className="auth-shell"><section className="auth-card"><div className="brand-mark">M</div><p className="eyebrow"><Icon name="shield" size={15} /> MATATU OS · CREATOR</p><h1>Run every SACCO from one place.</h1><p className="muted">Sign in to see businesses, buses, trips and payments.</p><form onSubmit={login}><label><span className="field-label"><Icon name="phone" size={15} /> Phone</span><input type="tel" inputMode="tel" autoComplete="username" value={phone} onChange={e => setPhone(e.target.value)} placeholder="+254 7xx xxx xxx" required /></label><label><span className="field-label"><Icon name="lock" size={15} /> Password</span><span className="password-row"><input type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required /><button type="button" className="peek" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}><Icon name={showPassword ? "eyeOff" : "eye"} size={18} /></button></span></label>{error && <p className="error" role="alert"><Icon name="warn" size={15} /> {error}</p>}<button disabled={loading}><Icon name="arrowRight" size={17} /> {loading ? "Signing in…" : "Sign in"}</button></form><small className={`status ${apiStatus}`}><Icon name={apiStatus === "online" ? "check" : "warn"} size={14} /> Server {apiStatus}</small></section><InstallApp appName="Matatu OS Creator" compact className="auth-install" /></main>;

  const liveTrips = trips.filter(trip => ["BOARDING", "IN_TRANSIT"].includes(trip.status)).length;
  const verifiedTotal = saccoStats?.revenue.totalVerifiedMinor != null
    ? new Intl.NumberFormat("en-KE", { style: "currency", currency: saccoStats.revenue.currency }).format(saccoStats.revenue.totalVerifiedMinor / 100)
    : "KES 0.00";
  const mapItems: LiveTripMapItem[] = fleetRadar.map(item => ({
    tripId: item.tripId,
    status: item.status,
    route: item.route,
    vehicle: item.vehicle,
    location: item.location ? { latitude: item.location.latitude, longitude: item.location.longitude, recordedAt: item.location.recordedAt } : null,
    isFresh: item.isFresh
  }));
  return <div className="app-shell">
    <aside>
      <div className="logo"><span className="brand-mark small">M</span><span>MATATU <em>OS</em></span></div>
      <p className="side-label">COMMAND CENTRE</p>
      <nav><a href="#businesses" className="active"><Icon name="building" size={17} /> Businesses</a><a href="#overview"><Icon name="bus" size={17} /> This business</a><a href="#sacco"><Icon name="map" size={17} /> SACCO detail</a><a href="#integration"><Icon name="wallet" size={17} /> Payments</a><a href="#support"><Icon name="help" size={17} /> Help</a></nav>
      <div className="side-footer"><span className="pulse" /> <span className="footer-status"><Icon name="check" size={13} /> Server {apiStatus}</span><button className="ghost" onClick={signOut}><Icon name="exit" size={15} /> Sign out</button></div>
    </aside>
    <main className="content">
      <header>
        <div><p className="eyebrow"><Icon name="calendar" size={15} /> {new Date().toLocaleDateString("en-KE", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p><h1>Hello, {user.displayName}</h1><p className="muted">Today at a glance.</p></div>
        <div className="user-chip"><span>{user.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{user.displayName}</strong><small>{isCreator ? "Platform creator" : user.role}</small></div></div>
      </header>
      {stepUp && (
        <form className={`step-up-card ${stepUp.needEnrollment ? "warn" : ""}`} onSubmit={confirmStepUp} aria-label="Authenticator confirmation">
          <strong>Authenticator confirmation required</strong>
          <p>{stepUp.needEnrollment ? `Enroll an authenticator app under Settings & help before you ${STEP_UP_PURPOSE[stepUp.scope]}.` : `Enter the current 6-digit code from your authenticator app — or one saved recovery code — to ${STEP_UP_PURPOSE[stepUp.scope]}. Each confirmation is single-use and expires in 5 minutes.`}</p>
          {!stepUp.needEnrollment && <label>Authenticator or recovery code<input autoComplete="one-time-code" maxLength={12} placeholder="6-digit code or XXXX-XXXX" value={stepUpCode} onChange={event => setStepUpCode(event.target.value.toUpperCase().replace(/[^0-9A-Z-]/g, "").slice(0, 12))} autoFocus required /></label>}
          {stepUpError && <p className="error" role="alert">{stepUpError}</p>}
          <div className="step-up-actions">
            <button disabled={stepUpBusy || (!stepUp.needEnrollment && stepUpCode.trim().length < 6)}>{stepUpBusy ? "Confirming…" : stepUp.needEnrollment ? "Open security settings" : "Confirm and continue"}</button>
            <button type="button" className="secondary" onClick={() => { setStepUp(null); setStepUpCode(""); setStepUpError(null); }}>Cancel</button>
          </div>
          {!stepUp.needEnrollment && <small>A recovery code is accepted once and is marked as used.</small>}
        </form>
      )}
      <section id="businesses" className="portfolio">
        <div className="portfolio-head">
          <div><p className="eyebrow"><Icon name="building" size={15} /> PLATFORM</p><h2>All businesses</h2></div>
          <div className="portfolio-actions">
            <button className="ghost" onClick={() => void refreshOverview()} disabled={overviewLoading}><Icon name="refresh" size={15} /> {overviewLoading ? "Refreshing…" : "Refresh"}</button>
            <span className="tag">{overview ? `${overview.totals.saccos} business${overview.totals.saccos === 1 ? "" : "es"}` : "Loading…"}</span>
          </div>
        </div>
        {overviewError && <p className="error" role="alert">{overviewError}. Cross-business oversight requires a platform creator session.</p>}
        {overview && <>
          <div className="portfolio-metrics">
            <Metric label="Businesses" value={String(overview.totals.saccos)} note={`${overview.totals.activeSaccos} active`} />
            <Metric label="Live trips" value={String(overview.totals.liveTrips)} note="Boarding or in transit, network-wide" />
            <Metric label="Vehicles" value={String(overview.totals.activeVehicles)} note="Active across all SACCOs" />
            <Metric label="Verified revenue" value={formatKes(overview.totals.verifiedRevenueMinor, overview.currency)} note="All businesses, verified payments" />
          </div>
          <div className="table-scroll">
            <table className="data-table portfolio-table">
              <thead><tr><th scope="col">Business</th><th scope="col">Plan</th><th scope="col">Status</th><th scope="col">Live</th><th scope="col">Vehicles</th><th scope="col">Routes</th><th scope="col">Trips</th><th scope="col">Quality</th><th scope="col">Verified revenue</th><th scope="col"><span className="sr-only">Open</span></th></tr></thead>
              <tbody>
                {overview.saccos.map(row => <tr key={row.id} className={sacco?.id === row.id ? "selected" : undefined}>
                  <th scope="row"><span className="sacco-name">{row.name}</span><small className="sacco-reg">{row.registration}</small></th>
                  <td><span className={`pill plan ${row.plan === "PREMIUM" ? "premium" : "basic"}`}>{row.plan}</span></td>
                  <td><span className={`pill ${row.active ? "on" : "off"}`}>{row.active ? "Active" : "Inactive"}</span></td>
                  <td>{row.counts.liveTrips}</td>
                  <td>{row.counts.activeVehicles}</td>
                  <td>{row.counts.activeRoutes}</td>
                  <td>{row.counts.totalTrips}</td>
                  <td>{row.quality.ratingCount > 0 && row.quality.averageStars != null ? <span className="quality-cell">{row.quality.averageStars.toFixed(2)}<small>★ · {row.quality.ratingCount}</small></span> : <span className="muted">No ratings</span>}</td>
                  <td>{formatKes(row.revenue.verifiedMinor, row.revenue.currency)}</td>
                  <td><button className="primary" onClick={() => { setSaccoId(row.id); void loadSacco(row.id); }} aria-label={`Open ${row.name}`}><Icon name="arrowRight" size={15} /> Open</button></td>
                </tr>)}
              </tbody>
            </table>
          </div>
          <p className="muted portfolio-foot">Aggregated {new Date(overview.generatedAt).toLocaleString("en-KE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })} from live records · opening a business loads its full workspace below. Creator oversight spans every business regardless of plan.</p>
        </>}
        {!overview && !overviewLoading && !overviewError && <div className="empty">No businesses yet. Create the first SACCO below.</div>}
        {overviewLoading && !overview && <p role="status" className="muted">Loading businesses…</p>}
        <div className="provision-panel">
          <div className="panel-head"><div><p className="eyebrow"><Icon name="users" size={15} /> ACCOUNT REVIEW</p><h2>Admin signup requests</h2></div><button className="ghost" onClick={() => void refreshAdminSignupRequests()} disabled={adminSignupLoading}><Icon name="refresh" size={15} /> {adminSignupLoading ? "Refreshing…" : "Refresh"}</button></div>
          <p className="muted">Review each verified phone and SACCO registration before granting administrator access.</p>
          {adminSignupError && <p className="error" role="alert">{adminSignupError}</p>}
          {adminSignupLoading && adminSignupRequests.length === 0 && <p className="muted" role="status">Loading requests…</p>}
          {!adminSignupLoading && adminSignupRequests.length === 0 && !adminSignupError && <div className="empty">No pending admin requests.</div>}
          {adminSignupRequests.length > 0 && <div className="rows">{adminSignupRequests.map(request => <div className="row" key={request.id}>
            <div><strong>{request.saccoName}</strong><small>{request.registration} · {request.displayName} · {request.phone}</small><small>Submitted {new Date(request.submittedAt).toLocaleString("en-KE")}</small></div>
            <div className="inline-actions"><button className="primary" onClick={() => void reviewAdminSignupRequest(request, true)} disabled={adminSignupBusyId !== null} aria-label={`Approve ${request.saccoName}`}>{adminSignupBusyId === request.id ? "Working…" : "Approve"}</button><button className="ghost" onClick={() => void reviewAdminSignupRequest(request, false)} disabled={adminSignupBusyId !== null} aria-label={`Reject ${request.saccoName}`}>Reject</button></div>
          </div>)}</div>}
        </div>
        <div className="provision-panel">
          <div className="panel-head"><div><p className="eyebrow"><Icon name="plus" size={15} /> NEW BUSINESS</p><h2>Create a SACCO</h2></div><span className="tag">Creator only</span></div>
          <p className="muted">Creates the business and a one-time invite for its first administrator. The administrator activates that invite on the SACCO Admin sign-in screen, then invites dispatchers, conductors and drivers.</p>
          <form className="provision-form" onSubmit={sendProvision}>
            <label><span className="field-label"><Icon name="building" size={15} /> SACCO name</span><input required minLength={2} value={saccoDraft.name} onChange={event => setSaccoDraft({ ...saccoDraft, name: event.target.value })} placeholder="e.g. Embassava SACCO" /></label>
            <label><span className="field-label"><Icon name="file" size={15} /> Registration</span><input required minLength={2} value={saccoDraft.registration} onChange={event => setSaccoDraft({ ...saccoDraft, registration: event.target.value.toUpperCase() })} placeholder="e.g. CS/12345" /></label>
            <label><span className="field-label"><Icon name="chart" size={15} /> Plan</span><select value={saccoDraft.plan} onChange={event => setSaccoDraft({ ...saccoDraft, plan: event.target.value as SaccoPlan })}><option value="BASIC">Basic</option><option value="PREMIUM">Premium</option></select></label>
            <label><span className="field-label"><Icon name="person" size={15} /> Administrator name</span><input required minLength={2} value={saccoDraft.adminName} onChange={event => setSaccoDraft({ ...saccoDraft, adminName: event.target.value })} placeholder="Full name" /></label>
            <label><span className="field-label"><Icon name="phone" size={15} /> Administrator phone</span><input required value={saccoDraft.adminPhone} onChange={event => setSaccoDraft({ ...saccoDraft, adminPhone: event.target.value })} placeholder="07xx xxx xxx" /></label>
            <button type="submit" disabled={provisionBusy}><Icon name="plus" size={16} /> {provisionBusy ? "Creating…" : "Create and invite admin"}</button>
          </form>
          {provisionError && <p className="error" role="alert">{provisionError}</p>}
          {provisionResult && <div className="issued-invite">
            <strong>{provisionResult.sacco.name} created · {provisionResult.sacco.registration} · {provisionResult.sacco.plan}</strong>
            <p>Share this one-time invite with {provisionResult.invite.displayName} ({provisionResult.invite.phoneMasked}). It expires {new Date(provisionResult.invite.expiresAt).toLocaleString("en-KE")}.</p>
            <code className="invite-code">{provisionResult.invite.token}</code>
            <div className="inline-actions"><button type="button" className="primary" onClick={() => void copyInviteCode(provisionResult.invite.token)}>{inviteCopied ? "Copied" : "Copy code"}</button><small>{provisionResult.invite.smsQueued ? "Also queued for SMS." : "SMS is not configured — share the code directly."}</small></div>
          </div>}
        </div>
        <div className="provision-panel">
          <div className="panel-head"><div><p className="eyebrow"><Icon name="chart" size={15} /> PREMIUM BILLING</p><h2>Grant or renew Premium</h2></div><span className="tag">Creator only</span></div>
          <p className="muted">Monthly Premium is KES 10,000 for 1–24 peak vehicles, KES 15,000 for 25–49 and KES 30,000 from 50. Use this to record a payment that did not come through the SACCO's M-Pesa checkout, or to extend a business as a trial. A 30-day term is added to the end of any active term.</p>
          <form className="provision-form" onSubmit={grantPremium}>
            <label><span className="field-label"><Icon name="building" size={15} /> Business</span><select required value={grantSaccoId} onChange={event => setGrantSaccoId(event.target.value)}><option value="">Select a business</option>{overview?.saccos.map(row => <option key={row.id} value={row.id}>{row.name} · {row.registration} · {row.plan}</option>)}</select></label>
            <label><span className="field-label"><Icon name="file" size={15} /> Reason</span><input required minLength={3} maxLength={200} value={grantNote} onChange={event => setGrantNote(event.target.value)} placeholder="e.g. Paid KES 10,000 by bank transfer on 12 Nov" /></label>
            <button type="submit" disabled={grantBusy || !grantSaccoId}><Icon name="chart" size={16} /> {grantBusy ? "Granting…" : "Grant 30 days of Premium"}</button>
          </form>
          {grantError && <p className="error" role="alert">{grantError}</p>}
          {grantResult && <div className="issued-invite"><strong>Premium active · {grantResult.plan}</strong><p>{grantResult.activeUntil ? `Paid through ${new Date(grantResult.activeUntil).toLocaleDateString("en-KE", { dateStyle: "long" })}` : "Platform grant recorded."} · {grantResult.peakVehicles} peak vehicle{grantResult.peakVehicles === 1 ? "" : "s"} · {formatKes(grantResult.priceMinor, grantResult.currency)} per month.</p></div>}
        </div>
      </section>
      <section id="overview" className="metric-grid">
        <Metric label="Active trips" value={String(liveTrips)} note={`${trips.length} trips in selected SACCO`} />
        <Metric label="Operational vehicles" value={String(vehicles.filter(vehicle => vehicle.active).length)} note={`${vehicles.length} vehicles registered`} />
        <Metric label="Active routes" value={String(routes.filter(route => route.active).length)} note={`${routes.length} routes registered`} />
        <Metric label="Verified collections" value={verifiedTotal} note={`${saccoStats?.counts.verifiedTransactions ?? 0} verified payments`} />
      </section>
      <section id="sacco" className="workspace">
        <div className="panel">
          <div className="panel-head"><div><p className="eyebrow"><Icon name="bus" size={15} /> WORKSPACE</p><h2>SACCO workspace</h2></div><span className="tag">Live records</span></div>
          <p className="muted">Pick a business from the table above, or paste its SACCO ID.</p>
          <div className="sacco-actions"><input value={saccoId} onChange={event => setSaccoId(event.target.value)} placeholder="SACCO ID" aria-label="SACCO ID" /><button onClick={() => { if (saccoId.trim()) void loadSacco(saccoId.trim()); }} disabled={!saccoId.trim()}><Icon name="search" size={15} /> Load</button></div>
          {sacco ? <div className="sacco-card"><strong>{sacco.name}</strong><span>{sacco.registration}</span><small>{sacco.active ? "Active" : "Inactive"}</small></div> : <div className="empty">No business loaded yet. Pick one above.</div>}
          {sacco && <dl className="workspace-facts"><div><dt>Fleet</dt><dd>{vehicles.length}</dd></div><div><dt>Routes</dt><dd>{routes.length}</dd></div><div><dt>Trips</dt><dd>{trips.length}</dd></div></dl>}
          {sacco && ratings && ratings.overall.count > 0 && (() => { const max = Math.max(...ratings.overall.distribution.map(d => d.count), 1); return (
            <div className="quality-card">
              <div className="panel-head"><div><p className="eyebrow"><Icon name="star" size={15} /> RATINGS</p><h2>Passenger ratings</h2></div><span className="tag">{ratings.overall.count} rating{ratings.overall.count === 1 ? "" : "s"}</span></div>
              <div className="quality-score"><strong>{ratings.overall.average.toFixed(2)}</strong><span className="quality-stars" aria-label={`Average ${ratings.overall.average.toFixed(1)} out of 5 stars`}>{"★".repeat(Math.round(ratings.overall.average))}{"☆".repeat(5 - Math.round(ratings.overall.average))}</span><small>average passenger rating across this network</small></div>
              <ul className="quality-bars">{[...ratings.overall.distribution].reverse().map(d => <li key={d.stars}><span>{d.stars}★</span><i style={{ width: `${(d.count / max) * 100}%` }} /><b>{d.count}</b></li>)}</ul>
              <p className="muted">Ratings are submitted by confirmed passengers after a completed trip · updated {new Date(ratings.generatedAt).toLocaleString("en-KE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}.</p>
            </div>
          ); })()}
          {error && <p className="error">{error}</p>}
        </div>
        <div className="panel creator-map-panel">
          <Suspense fallback={<p role="status">Loading map…</p>}>
            <LiveLeafletMap
              title="Buses on the road"
              items={mapItems}
              saccoId={sacco?.id ?? ""}
              apiBaseUrl={apiBaseUrl}
              token={sessionToken(SESSION_KEY) ?? ""}
              emptyMessage="Buses show here only while a trip is boarding or on the road with the driver's GPS on."
              tileUrl={import.meta.env.VITE_MAP_TILE_URL}
              tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
            />
          </Suspense>
          {mapError && <p className="error" role="alert"><Icon name="warn" size={15} /> GPS could not refresh: {mapError}. Last seen positions stay on screen.</p>}
        </div>
      </section>
      <section id="integration" className="integration-panel" aria-labelledby="integration-title">
        <div className="integration-heading">
          <div><p className="eyebrow"><Icon name="wallet" size={15} /> M-PESA</p><h2 id="integration-title">M-Pesa integration</h2></div>
          <div className="integration-actions">
            <button className="ghost" onClick={() => void refreshPaymentsIntegration()} disabled={paymentsStatus === "loading"}><Icon name="refresh" size={15} /> {paymentsStatus === "loading" ? "Refreshing…" : "Refresh"}</button>
            <button onClick={() => void checkMpesaCredentials()} disabled={probing || paymentsStatus !== "idle"} title="Requests a Daraja OAuth token only — no payment is made and no money moves."><Icon name="key" size={15} /> {probing ? "Testing…" : "Test keys"}</button>
          </div>
        </div>
        <p className="muted">Platform-wide M-Pesa setup. It shows which settings are present — never the secret values. Customer payments settle only once Safaricom can reach a public HTTPS callback.</p>
        {paymentsError && <p className="error" role="alert">{paymentsError}. Integration status requires a platform creator session.</p>}
        {paymentsStatus === "loading" && !paymentsReadiness && <p role="status" className="muted">Checking M-Pesa configuration…</p>}
        {paymentsReadiness && (
          <>
            <div className="integration-status">
              <StatusRow ok={paymentsReadiness.stk.configured} label="Customer payments" detail={paymentsReadiness.stk.configured ? "Consumer key, secret, short code, passkey and callback are all set" : `Missing: ${["Consumer key", "Consumer secret", "Short code", "Passkey", "Callback URL"].filter((_, i) => ![paymentsReadiness.stk.consumerKey, paymentsReadiness.stk.consumerSecret, paymentsReadiness.stk.shortCode, paymentsReadiness.stk.passkey, paymentsReadiness.stk.callbackUrl][i]).join(", ")}`} />
              <StatusRow ok={paymentsReadiness.stk.callbackUrlSecure} warn={!paymentsReadiness.stk.callbackUrlSecure && paymentsReadiness.stk.callbackUrl} label="Secure callback" detail={paymentsReadiness.stk.callbackUrlSecure ? "Safaricom can reach the callback securely" : "Safaricom needs a public HTTPS callback — deploy behind TLS or use a tunnel"} />
              <StatusRow ok={paymentsReadiness.callback.tokenConfigured} label="Callback token" detail={paymentsReadiness.callback.tokenConfigured ? "Incoming callbacks are checked" : "Set MPESA_CALLBACK_TOKEN so callbacks can be verified"} />
              <StatusRow ok={paymentsReadiness.b2c.configured} label="Payouts (money out)" detail={paymentsReadiness.b2c.configured ? "Initiator, security credential and result/timeout URLs are set" : `Missing: ${["Initiator name", "Security credential", "Result URL", "Timeout URL"].filter((_, i) => ![paymentsReadiness.b2c.initiatorName, paymentsReadiness.b2c.securityCredential, paymentsReadiness.b2c.resultUrl, paymentsReadiness.b2c.queueTimeoutUrl][i]).join(", ")}`} />
              <StatusRow ok={paymentsReadiness.payoutMode === "live"} label={`Payout mode: ${paymentsReadiness.payoutMode}`} detail={paymentsReadiness.payoutMode === "live" ? "Payouts are sent to M-Pesa and settle on the B2C result callback" : paymentsReadiness.payoutMode === "simulated" ? "Development simulation only — no money moves and no ledger entry is written" : "Payouts are disabled for this deployment"} />
            </div>
            <p className="integration-env"><span className="tag">{paymentsReadiness.environment === "production" ? "Daraja Production" : "Daraja Sandbox"}</span> <span className="tag">{paymentsReadiness.nodeEnv}</span></p>
          </>
        )}
        {mpesaProbe && (
          <div className={`integration-probe ${mpesaProbe.ok ? "ok" : "bad"}`} role="status">
            <strong>{mpesaProbe.ok ? "Credentials valid" : mpesaProbe.configured ? "Credentials rejected" : "Not configured"}</strong>
            <p>{mpesaProbe.message}</p>
            <small>The check requests a Daraja OAuth token only; it does not move money or create a payment.</small>
          </div>
        )}
        {probeError && <p className="error" role="alert">{probeError}</p>}
      </section>
      <section id="support" className="support-panel" aria-labelledby="support-title">
        <div className="support-heading"><span className="eyebrow"><Icon name="help" size={15} /> HELP & SETTINGS</span><h2 id="support-title">Settings & help</h2></div>
        <InstallApp appName="Matatu OS Creator" className="support-install" />
        <div className="support-grid">
          <div className="support-card"><label htmlFor="depth-mode">Interface depth</label><select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}><option value="standard">Standard</option><option value="enhanced">Enhanced 3D depth</option></select><p>Enhanced depth adds stronger layered surfaces and elevation. Your device’s reduced-motion preference is respected.</p></div>
          <div className="support-card"><strong>Signed-in account</strong><p>{user.displayName} · {user.role.replace("_", " ")}</p><p>Use the SACCO workspace field to load network data. Only the data permitted by your platform role is returned.</p></div>
          <div className="support-card mfa-card" id="mfa">
            <strong>Two-factor authentication</strong>
            {mfaStatusError ? <p role="alert">{mfaStatusError}</p> : mfaStatus?.verified ? (
              <>
                <p>An authenticator app is enrolled. Payouts and M-Pesa credential checks can require a fresh code when enforcement is enabled.</p>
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
                <p>{mfaStatus?.enrolled ? "Your previous enrollment was not completed. Restart setup to finish pairing your authenticator app." : "Pair an authenticator app so a stolen password alone cannot approve platform payouts or credential checks."}</p>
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
          <details><summary>Where do I check payments and collections?</summary><p>The <strong>Verified collections</strong> metric totals server-confirmed payments in the selected SACCO, and <strong>M-Pesa integration</strong> shows platform-wide readiness: keys, HTTPS callback and payout mode. Transaction-level collections, the split ledger, the reconciliation statement and payouts live in that SACCO’s Admin app, because Creator oversight does not move or edit tenant money.</p></details>
          <details><summary>Why can’t I see or edit some records?</summary><p>Creator access is authoritative but read-only for a tenant’s operations. You can load a SACCO workspace and review its fleet, routes, trips, ratings and payments, but routes, trips, staff and disbursements are changed by that SACCO’s own staff in Admin. A workspace that will not load usually means the SACCO ID is wrong or your Creator membership needs review.</p></details>
          <details><summary>Why is the fleet map empty?</summary><p>The map plots a trip only while it is <strong>BOARDING</strong> or <strong>IN_TRANSIT</strong> and its driver is reporting GPS. Drivers share location only in transit, with permission and the app open; conductors never report GPS. A scheduled trip stays off the map until its driver starts it, and positions older than 90 seconds are marked stale. No positions are simulated.</p></details>
          <details><summary>Need access to a SACCO?</summary><p>Enter its SACCO ID in the workspace field. If access is denied, ask a platform administrator to verify your role and membership.</p></details>
        </div>
      </section>
    </main>
  </div>;
}

function Metric({ label, value, note }: { label: string; value: string; note: string }) { return <article className="metric"><span>{label}</span><strong>{value}</strong><small>{note}</small></article>; }

function StatusRow({ ok, label, detail, warn = false }: { ok: boolean; label: string; detail: string; warn?: boolean }) {
  const state = ok ? "ok" : warn ? "warn" : "bad";
  return <div className={`status-row ${state}`}><span className="status-dot" aria-hidden="true"><Icon name={ok ? "check" : "warn"} size={16} /></span><span className="sr-only">{state === "ok" ? "Ready" : state === "warn" ? "Warning" : "Action needed"}: </span><div><strong>{label}</strong><p>{detail}</p></div></div>;
}

function formatKes(minor: number, currency = "KES") {
  return new Intl.NumberFormat("en-KE", { style: "currency", currency }).format((minor ?? 0) / 100);
}

function formatSecret(secret: string) {
  return secret.match(/.{1,4}/g)?.join(" ") ?? secret;
}

const STEP_UP_PURPOSE: Record<MfaScope, string> = {
  "finance.disburse": "approve a payout",
  "payments.integration.probe": "check M-Pesa credentials",
  "payments.credentials.manage": "change a business's M-Pesa setup",
  "staff.manage": "manage staff access",
  "platform.provision": "provision a business or grant Premium",
  "billing.subscribe": "pay for Premium"
};

export default App;
