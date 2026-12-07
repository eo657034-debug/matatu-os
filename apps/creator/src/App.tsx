import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { ApiClientError, MatatuApiClient, endSession, resumeSession, sessionRejected, sessionToken, startSession } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { AdminAccessRequestSummary, FleetRadarItem, MfaEnrollment, MfaScope, MfaStatus, MpesaProbeResult, PaymentsReadiness, PlatformOverview, RatingsResponse, RouteSummary, SaccoOperationsSummary, SaccoSummary, SubscriptionSummary, TripSummary, UserSummary, VehicleSummary } from "@matatu/shared-types";
import { AssistantDock, Icon, InstallApp, PageFrame, Pages, usePageRoute } from "@matatu/ui";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
const SESSION_KEY = "matatu_creator_session";
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
const PAGES = [
  { id: "businesses", label: "Businesses", icon: "building", title: "Businesses", hint: "Every SACCO you run on Matatu OS." },
  { id: "overview", label: "This business", icon: "bus", title: "This business", hint: "The selected SACCO at a glance." },
  { id: "sacco", label: "SACCO detail", icon: "map", title: "SACCO detail", hint: "Fleet, routes and live trips." },
  { id: "integration", label: "Payments", icon: "wallet", title: "Payments", hint: "M-Pesa health and settlement readiness." },
  { id: "support", label: "Help", icon: "help", title: "Settings & help", hint: "Security, appearance and support." }
] as const;
const PAGE_IDS = PAGES.map(item => item.id);

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const { page, navigate } = usePageRoute(PAGE_IDS, "businesses");
  const pageInfo = PAGES.find(item => item.id === page) ?? PAGES[0];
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
  const [adminAccessRequests, setAdminAccessRequests] = useState<AdminAccessRequestSummary[]>([]);
  const [adminAccessLoading, setAdminAccessLoading] = useState(false);
  const [adminAccessError, setAdminAccessError] = useState<string | null>(null);
  const [adminAccessNotice, setAdminAccessNotice] = useState<string | null>(null);
  const [adminAccessBusyId, setAdminAccessBusyId] = useState<string | null>(null);
  const [adminAccessInvitations, setAdminAccessInvitations] = useState<Record<string, { code: string; expiresAt: string }>>({});
  const [adminAccessCopiedId, setAdminAccessCopiedId] = useState<string | null>(null);
  const [adminRecoveryLinks, setAdminRecoveryLinks] = useState<Record<string, { url: string; expiresAt: string }>>({});
  const [adminRecoveryCopiedId, setAdminRecoveryCopiedId] = useState<string | null>(null);
  const [grantSaccoId, setGrantSaccoId] = useState("");
  const [grantNote, setGrantNote] = useState("");
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [grantResult, setGrantResult] = useState<SubscriptionSummary | null>(null);
  const [restoreState, setRestoreState] = useState<"idle" | "retrying" | "offline">("idle");

  const isCreator = useMemo(() => user?.role === "CREATOR", [user]);
  const adminAccessLocked = adminAccessBusyId !== null || stepUp?.scope === "staff.manage";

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
    }).catch(cause => { if (sessionRejected(cause)) signOut(); else setRestoreState("offline"); });
  }, []);
  async function retryRestore() {
    setRestoreState("retrying");
    try {
      const profile = await api.me();
      if (profile.role !== "CREATOR") { signOut(); setError("Use a platform creator account to access this app."); return; }
      setUser(profile);
      setRestoreState("idle");
    } catch (cause) {
      if (sessionRejected(cause)) { signOut(); return; }
      setRestoreState("offline");
    }
  }
  async function refreshAdminAccessRequests() {
    setAdminAccessLoading(true); setAdminAccessError(null);
    try { setAdminAccessRequests(await api.adminAccessRequests()); }
    catch { setAdminAccessError("Unable to load Admin access requests. Check your connection and try again."); }
    finally { setAdminAccessLoading(false); }
  }
  async function reviewAdminAccessRequest(request: AdminAccessRequestSummary, decision: "approve" | "reject") {
    if (!isCreator || adminAccessLocked) return;
    setAdminAccessError(null); setAdminAccessNotice(null);
    setAdminAccessInvitations(current => { const next = { ...current }; delete next[request.id]; return next; });
    const run = async () => {
      setAdminAccessBusyId(request.id);
      try {
        const result = await api.reviewAdminAccessRequest(request.id, decision);
        if (result.status === "APPROVED") {
          setAdminAccessInvitations(current => ({ ...current, [request.id]: { code: result.activationCode, expiresAt: result.inviteExpiresAt } }));
          setAdminAccessNotice(`Request approved. Copy the one-time activation code below and share it privately with ${request.name}.`);
        } else {
          setAdminAccessNotice("Request rejected. The applicant can check the decision using their request code.");
        }
        await refreshAdminAccessRequests();
      } catch (cause) {
        if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
          handleStepUpRequired(cause, "staff.manage", run);
        } else {
          setAdminAccessError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to update this request. Refresh the list and try again.");
        }
      } finally {
        setAdminAccessBusyId(null);
      }
    };
    await run();
  }
  async function reissueAdminInvitation(request: AdminAccessRequestSummary) {
    if (!isCreator || adminAccessLocked) return;
    setAdminAccessError(null); setAdminAccessNotice(null);
    setAdminAccessInvitations(current => { const next = { ...current }; delete next[request.id]; return next; });
    const run = async () => {
      setAdminAccessBusyId(request.id);
      try {
        const result = await api.reissueAdminInvitation(request.id);
        setAdminAccessInvitations(current => ({ ...current, [request.id]: { code: result.activationCode, expiresAt: result.inviteExpiresAt } }));
        setAdminAccessNotice(`A new one-time activation code is ready for ${request.name}. The previous code no longer works.`);
        await refreshAdminAccessRequests();
      } catch (cause) {
        if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
          handleStepUpRequired(cause, "staff.manage", run);
        } else {
          setAdminAccessError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to reissue the activation code. Refresh the list and try again.");
        }
      } finally {
        setAdminAccessBusyId(null);
      }
    };
    await run();
  }
  async function revokeAdminInvitation(request: AdminAccessRequestSummary) {
    if (!isCreator || adminAccessLocked) return;
    setAdminAccessError(null); setAdminAccessNotice(null);
    const run = async () => {
      setAdminAccessBusyId(request.id);
      try {
        await api.revokeAdminInvitation(request.id);
        setAdminAccessInvitations(current => { const next = { ...current }; delete next[request.id]; return next; });
        setAdminAccessNotice(`The activation code for ${request.name} has been revoked. It can no longer be used.`);
        await refreshAdminAccessRequests();
      } catch (cause) {
        if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
          handleStepUpRequired(cause, "staff.manage", run);
        } else {
          setAdminAccessError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to revoke this activation code. Refresh the list and try again.");
        }
      } finally {
        setAdminAccessBusyId(null);
      }
    };
    await run();
  }
  async function issueAdminRecoveryLink(request: AdminAccessRequestSummary) {
    if (!isCreator || adminAccessLocked) return;
    setAdminAccessError(null); setAdminAccessNotice(null);
    setAdminRecoveryLinks(current => { const next = { ...current }; delete next[request.id]; return next; });
    const run = async () => {
      setAdminAccessBusyId(request.id);
      try {
        const result = await api.issueAdminPasswordResetLink(request.id);
        setAdminRecoveryLinks(current => ({ ...current, [request.id]: { url: result.resetUrl, expiresAt: result.expiresAt } }));
        setAdminAccessNotice(`A private recovery link is ready for ${request.name}. It expires in 30 minutes; share it only with this Admin.`);
      } catch (cause) {
        if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
          handleStepUpRequired(cause, "staff.manage", run);
        } else {
          setAdminAccessError("Unable to create a recovery link. Confirm the Admin is active, then try again.");
        }
      } finally { setAdminAccessBusyId(null); }
    };
    await run();
  }
  async function copyAdminInvitation(requestId: string) {
    const invitation = adminAccessInvitations[requestId];
    if (!invitation) return;
    try {
      await navigator.clipboard.writeText(invitation.code);
      setAdminAccessCopiedId(requestId);
      setAdminAccessNotice("Activation code copied. Share it only with the approved Admin through a private channel.");
    } catch {
      setAdminAccessCopiedId(null);
      setAdminAccessNotice("Copy was unavailable. Select the activation code above and copy it privately.");
    }
  }
  useEffect(() => { if (user && saccoId) void loadSacco(saccoId); }, [user]);
  useEffect(() => { if (user) void refreshOverview(); }, [user]);
  useEffect(() => {
    if (!isCreator) return;
    let active = true;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      setAdminAccessLoading(true);
      try {
        const requests = await api.adminAccessRequests();
        if (active) { setAdminAccessRequests(requests); setAdminAccessError(null); }
      } catch {
        if (active) setAdminAccessError("Unable to load Admin access requests. Check your connection and try again.");
      } finally {
        refreshing = false;
        if (active) setAdminAccessLoading(false);
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 30_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [isCreator]);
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
    catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to sign in"); }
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
    if (cause instanceof ApiClientError && (cause.code === "MFA_ENROLLMENT_REQUIRED" || cause.code === "MFA_STEP_UP_REQUIRED")) {
      setStepUp({ scope, needEnrollment: cause.code === "MFA_ENROLLMENT_REQUIRED", retry });
      setStepUpCode(""); setStepUpError(null);
    }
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
    setUser(null); setSacco(null); setVehicles([]); setRoutes([]); setTrips([]); setSaccoStats(null); setFleetRadar([]); setMapError(null); setRatings(null); setOverview(null); setOverviewError(null); setPaymentsReadiness(null); setPaymentsStatus("idle"); setPaymentsError(null); setMpesaProbe(null); setProbeError(null); setProbing(false); setMfaStatus(null); setMfaStatusError(null); setMfaEnrollment(null); setMfaCode(""); setMfaBusy(false); setMfaIssue(null); setMfaNotice(null); setRemovingMfa(false); setStepUp(null); setStepUpCode(""); setStepUpBusy(false); setStepUpError(null);
  }

  if (!user) return <main className="auth-shell"><section className="auth-card"><div className="brand-mark">M</div><p className="eyebrow"><Icon name="shield" size={15} /> MATATU OS · CREATOR</p><h1>Run every SACCO from one place.</h1><p className="muted">Sign in to see businesses, buses, trips and payments.</p>{restoreState !== "idle" && <div className="restore-banner" role="alert"><Icon name="warn" size={15} /> You are still signed in on this device — Matatu OS just cannot be reached right now.<button type="button" disabled={restoreState === "retrying"} onClick={() => void retryRestore()}>{restoreState === "retrying" ? "Trying…" : "Try again"}</button></div>}<form onSubmit={login}><label><span className="field-label"><Icon name="phone" size={15} /> Phone</span><input value={phone} onChange={e => setPhone(e.target.value)} placeholder="+254 7xx xxx xxx" required /></label><label><span className="field-label"><Icon name="lock" size={15} /> Password</span><span className="password-row"><input type={showPassword ? "text" : "password"} value={password} onChange={e => setPassword(e.target.value)} required /><button type="button" className="peek" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}><Icon name={showPassword ? "eyeOff" : "eye"} size={18} /></button></span></label>{error && <p className="error" role="alert"><Icon name="warn" size={15} /> {error}</p>}<button disabled={loading}><Icon name="arrowRight" size={17} /> {loading ? "Signing in…" : "Sign in"}</button></form><small className={`status ${apiStatus}`}><Icon name={apiStatus === "online" ? "check" : "warn"} size={14} /> Server {apiStatus}</small></section><InstallApp appName="Matatu OS Creator" compact className="auth-install" /></main>;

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
    {saccoId.trim() && <AssistantDock saccoId={saccoId.trim()} client={api} subtitle="Creator assistant" suggestions={["How is the platform doing?", "Pick a business and pay a payout", "Which trips are late?"]} />}
    <aside>
      <div className="logo"><span className="brand-mark small">M</span><span>MATATU <em>OS</em></span></div>
      <p className="side-label">COMMAND CENTRE</p>
      <nav aria-label="Main navigation">{PAGES.map(item => <a key={item.id} href={`#${item.id}`} className={page === item.id ? "active" : ""} aria-current={page === item.id ? "page" : undefined} onClick={() => navigate(item.id)}><Icon name={item.icon} size={17} /> {item.label}</a>)}</nav>
      <div className="side-footer"><span className="pulse" /> <span className="footer-status"><Icon name="check" size={13} /> Server {apiStatus}</span><button className="ghost" onClick={signOut}><Icon name="exit" size={15} /> Sign out</button></div>
    </aside>
    <main className="content">
      <header>
        <div><p className="eyebrow"><Icon name="calendar" size={15} /> {new Date().toLocaleDateString("en-KE", { weekday: "long", day: "numeric", month: "long", year: "numeric" })} · Hello, {user.displayName.split(" ")[0]}</p><h1>{pageInfo.title}</h1><p className="muted">{pageInfo.hint}</p></div>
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
      <PageFrame>
        <Pages active={page}>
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
                  <td><button className="primary" onClick={() => { setSaccoId(row.id); void loadSacco(row.id); navigate("overview"); }} aria-label={`Open ${row.name}`}><Icon name="arrowRight" size={15} /> Open</button></td>
                </tr>)}
              </tbody>
            </table>
          </div>
          <p className="muted portfolio-foot">Aggregated {new Date(overview.generatedAt).toLocaleString("en-KE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })} from live records · opening a business loads its workspace on the This business page. Creator oversight spans every business regardless of plan.</p>
        </>}
        {!overview && !overviewLoading && !overviewError && <div className="empty">No businesses yet. A prospective Admin can register a SACCO from the SACCO Admin app; review the application here.</div>}
        {overviewLoading && !overview && <p role="status" className="muted">Loading businesses…</p>}
        <div className="provision-panel">
          <div className="panel-head">
            <div><p className="eyebrow"><Icon name="users" size={15} /> ACCESS</p><h2>Admin access requests</h2></div>
            <div className="inline-actions"><span className="tag">{adminAccessRequests.filter(request => request.status === "PENDING").length} waiting</span><button type="button" className="ghost" onClick={() => void refreshAdminAccessRequests()} disabled={adminAccessLoading}><Icon name="refresh" size={15} /> {adminAccessLoading ? "Refreshing…" : "Refresh"}</button></div>
          </div>
          <p className="muted">Verify the SACCO registration and approve or reject the application. Approval creates a new BASIC SACCO when needed and issues a one-time activation code for the applicant's existing account. Share the code privately; it is displayed only after you issue it.</p>
          {adminAccessNotice && <p className="notice success" role="status">{adminAccessNotice}</p>}
          {adminAccessError && <p className="error" role="alert">{adminAccessError}</p>}
          {adminAccessLoading && adminAccessRequests.length === 0 && <p className="muted" role="status">Loading requests…</p>}
          {!adminAccessLoading && adminAccessRequests.length === 0 && <p className="empty">There are no Admin access requests yet.</p>}
          {adminAccessRequests.length > 0 && <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th scope="col">Applicant</th><th scope="col">Requested SACCO</th><th scope="col">Status</th><th scope="col">Requested</th><th scope="col">Action</th></tr></thead>
              <tbody>{[...adminAccessRequests].sort((a, b) => Number(b.status === "PENDING") - Number(a.status === "PENDING")).map(request => <tr key={request.id}>
                <th scope="row">{request.name}<small className="sacco-reg">{request.phone}</small>{request.email && <small className="sacco-reg">{request.email}</small>}</th>
                <td>{request.saccoName}<small className="sacco-reg">{request.saccoRegistration}</small></td>
                <td><span className={`pill ${request.status === "PENDING" ? "off" : "on"}`}>{request.status === "ACTIVATED" ? "Active" : request.status[0] + request.status.slice(1).toLowerCase()}</span></td>
                <td>{new Date(request.createdAt).toLocaleDateString("en-KE", { dateStyle: "medium" })}</td>
                <td><div className="inline-actions">
                  {request.status === "PENDING" && <><button type="button" className="primary" disabled={adminAccessLocked} onClick={() => void reviewAdminAccessRequest(request, "approve")}>{adminAccessBusyId === request.id ? "Working…" : "Approve"}</button><button type="button" className="ghost" disabled={adminAccessLocked} onClick={() => void reviewAdminAccessRequest(request, "reject")}>Reject</button></>}
                  {request.status === "APPROVED" && <>
                    <button type="button" className="ghost" disabled={adminAccessLocked} onClick={() => void reissueAdminInvitation(request)}>{adminAccessBusyId === request.id ? "Working…" : request.inviteExpiresAt ? "Reissue code" : "Issue code"}</button>
                    {request.inviteExpiresAt && <button type="button" className="ghost" disabled={adminAccessLocked} onClick={() => void revokeAdminInvitation(request)}>Revoke code</button>}
                  </>}
                  {request.status === "ACTIVATED" && <button type="button" className="ghost" disabled={adminAccessLocked} onClick={() => void issueAdminRecoveryLink(request)}>{adminAccessBusyId === request.id ? "Working…" : "Create recovery link"}</button>}
                </div></td>
              </tr>)}</tbody>
            </table>
          </div>}
          {Object.entries(adminAccessInvitations).map(([requestId, invitation]) => {
            const request = adminAccessRequests.find(item => item.id === requestId);
            if (!request) return null;
            return <div key={requestId} className="issued-invite activation-link-card" role="status">
              <strong>One-time activation code for {request.name}</strong>
              <p>It expires {new Date(invitation.expiresAt).toLocaleString("en-KE")}. Share the code only with this Admin through a private channel. The Admin must sign in to their registered account before using it.</p>
              <input aria-label={`Activation code for ${request.name}`} value={invitation.code} readOnly onFocus={event => event.currentTarget.select()} />
              <button type="button" className="ghost" onClick={() => void copyAdminInvitation(requestId)}>{adminAccessCopiedId === requestId ? "Copied" : "Copy activation code"}</button>
            </div>;
          })}
          {Object.entries(adminRecoveryLinks).map(([requestId, recovery]) => {
            const request = adminAccessRequests.find(item => item.id === requestId);
            if (!request) return null;
            return <div key={requestId} className="issued-invite activation-link-card" role="status">
              <strong>Private password recovery link for {request.name}</strong>
              <p>It expires {new Date(recovery.expiresAt).toLocaleString("en-KE")}. Send it only to this Admin through a private channel.</p>
              <input aria-label={`Password recovery link for ${request.name}`} value={recovery.url} readOnly onFocus={event => event.currentTarget.select()} />
              <button type="button" className="ghost" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(recovery.url);
                  setAdminRecoveryCopiedId(requestId);
                  setAdminAccessNotice("Recovery link copied. Share it only with this Admin through a private channel.");
                } catch {
                  setAdminRecoveryCopiedId(null);
                  setAdminAccessNotice("Copy was unavailable. Select the recovery link above and copy it privately.");
                }
              }}>{adminRecoveryCopiedId === requestId ? "Copied" : "Copy recovery link"}</button>
            </div>;
          })}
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
      <div id="overview" className="overview-page">
      <section className="metric-grid">
        <Metric label="Active trips" value={String(liveTrips)} note={`${trips.length} trips in selected SACCO`} />
        <Metric label="Operational vehicles" value={String(vehicles.filter(vehicle => vehicle.active).length)} note={`${vehicles.length} vehicles registered`} />
        <Metric label="Active routes" value={String(routes.filter(route => route.active).length)} note={`${routes.length} routes registered`} />
        <Metric label="Verified collections" value={verifiedTotal} note={`${saccoStats?.counts.verifiedTransactions ?? 0} verified payments`} />
      </section>
      <section className="next-steps" aria-label="Continue">
        <a href="#sacco" onClick={() => navigate("sacco")}><span className="next-icon"><Icon name="map" size={18} /></span><div><strong>{sacco ? sacco.name : "SACCO detail"}</strong><small>Fleet, routes and the live map</small></div><Icon name="arrowRight" size={16} /></a>
        <a href="#integration" onClick={() => navigate("integration")}><span className="next-icon"><Icon name="wallet" size={18} /></span><div><strong>Payments</strong><small>M-Pesa health and settlement readiness</small></div><Icon name="arrowRight" size={16} /></a>
        <a href="#businesses" onClick={() => navigate("businesses")}><span className="next-icon"><Icon name="building" size={18} /></span><div><strong>All businesses</strong><small>Compare every SACCO you run</small></div><Icon name="arrowRight" size={16} /></a>
      </section>
      </div>
      <section id="sacco" className="workspace">
        <div className="panel">
          <div className="panel-head"><div><p className="eyebrow"><Icon name="bus" size={15} /> WORKSPACE</p><h2>SACCO workspace</h2></div><span className="tag">Live records</span></div>
          <p className="muted">Paste a SACCO ID, or open a business from the <a href="#businesses" onClick={() => navigate("businesses")}>Businesses page</a>.</p>
          <div className="sacco-actions"><input value={saccoId} onChange={event => setSaccoId(event.target.value)} placeholder="SACCO ID" aria-label="SACCO ID" /><button onClick={() => { if (saccoId.trim()) void loadSacco(saccoId.trim()); }} disabled={!saccoId.trim()}><Icon name="search" size={15} /> Load</button></div>
          {sacco ? <div className="sacco-card"><strong>{sacco.name}</strong><span>{sacco.registration}</span><small>{sacco.active ? "Active" : "Inactive"}</small></div> : <div className="empty">No business loaded yet. Open one from the Businesses page.</div>}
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
        </Pages>
      </PageFrame>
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
  "platform.provision": "grant Premium",
  "billing.subscribe": "pay for Premium"
};

export default App;
