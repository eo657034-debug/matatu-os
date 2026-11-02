import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ApiClientError, MatatuApiClient } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { FinancialLedgerEntry, FinancialLedgerSummary, FleetRadarItem, IncidentReportSummary, PayoutSummary, RouteSummary, SaccoSummary, TripManifest, TripSummary, UserSummary, VehicleSummary } from "@matatu/shared-types";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const api = new MatatuApiClient({ baseUrl: import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8080" });
type ResourceState = { sacco: SaccoSummary | null; vehicles: VehicleSummary[]; routes: RouteSummary[]; trips: TripSummary[] };
const empty: ResourceState = { sacco: null, vehicles: [], routes: [], trips: [] };
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
const navigationItems = [
  { id: "overview", label: "Overview" },
  { id: "radar", label: "Live map & radar" },
  { id: "fleet", label: "Fleet & drivers" },
  { id: "routes", label: "Routes & fares" },
  { id: "trips", label: "Trips & schedules" },
  { id: "finance", label: "Financial ledger" },
  { id: "incidents", label: "Incidents" },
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
  const [ledgerSummary, setLedgerSummary] = useState<FinancialLedgerSummary | null>(null);
  const [ledgerEntries, setLedgerEntries] = useState<FinancialLedgerEntry[]>([]);
  const [payoutsList, setPayoutsList] = useState<PayoutSummary[]>([]);
  const [reconcilingPayoutId, setReconcilingPayoutId] = useState<string | null>(null);
  const [incidentsList, setIncidentsList] = useState<IncidentReportSummary[]>([]);
  const [incidentDraft, setIncidentDraft] = useState({ category: "BREAKDOWN", severity: "MEDIUM", description: "", vehicleId: "" });
  const [fleetRadar, setFleetRadar] = useState<FleetRadarItem[]>([]);
  const [workspaceWarnings, setWorkspaceWarnings] = useState<string[]>([]);
  const [radarError, setRadarError] = useState<string | null>(null);
  const [radarUpdatedAt, setRadarUpdatedAt] = useState<string | null>(null);
  const [disburseDraft, setDisburseDraft] = useState({ phone: "", amount: "", remarks: "Owner daily earnings", accountType: "VEHICLE_OWNER_PAYOUT" as const });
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
  }, [user, workspaceLoaded, saccoId]);
  async function loadWorkspace(id: string, role?: UserSummary["role"]) {
    const workspaceId = id.trim();
    if (!workspaceId) { setError("Enter a SACCO ID to load its workspace."); setResources(empty); setWorkspaceLoaded(false); setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); return; }
    setLoading(true); setError(null); setSuccess(null); setResources(empty); setWorkspaceLoaded(false);
    setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null);
    try {
      const [sacco, vehicles, routes, trips] = await Promise.all([
        api.sacco(workspaceId), api.vehicles(workspaceId), api.routes(workspaceId), api.trips(workspaceId)
      ]);
      const canViewFinance = (role ?? user?.role) === "SACCO_ADMIN";
      const [ledgerResult, payoutsResult, incidentsResult, radarResult] = await Promise.allSettled([
        canViewFinance ? api.financialLedger(workspaceId) : Promise.resolve(null),
        canViewFinance ? api.payouts(workspaceId) : Promise.resolve([] as PayoutSummary[]),
        api.incidents(workspaceId),
        api.fleetRadar(workspaceId)
      ]);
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
      if (incidentsResult.status === "fulfilled") setIncidentsList(incidentsResult.value);
      else warnings.push(`Incidents: ${incidentsResult.reason instanceof Error ? incidentsResult.reason.message : "Unable to load incident records"}`);
      if (radarResult.status === "fulfilled") {
        setFleetRadar(radarResult.value);
        setRadarUpdatedAt(new Date().toISOString());
      } else setRadarError(radarResult.reason instanceof Error ? radarResult.reason.message : "Unable to load fleet GPS data");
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
  function signOut() { sessionStorage.removeItem("matatu_admin_token"); api.setToken(undefined); setUser(null); setResources(empty); setWorkspaceLoaded(false); setLedgerSummary(null); setLedgerEntries([]); setPayoutsList([]); setReconcilingPayoutId(null); setIncidentsList([]); setFleetRadar([]); setWorkspaceWarnings([]); setRadarError(null); setRadarUpdatedAt(null); setError(null); setSuccess(null); }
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

  async function handleDisburse(event: React.FormEvent) {
    event.preventDefault(); setError(null); setSuccess(null); setLoading(true);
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
    try {
      const manifest = await api.tripManifest(saccoId, tripId);
      setSelectedManifest(manifest);
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Unable to load passenger manifest");
    } finally {
      setManifestLoading(false);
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
  if (!user) return <main className="auth"><form className="login" onSubmit={login}><div className="mark">M</div><span className="kicker">SACCO ADMIN CONSOLE</span><h1>Run every trip with confidence.</h1><p>Fleet, routes and operations in one tenant-secured workspace.</p><label>Phone<input value={phone} onChange={e => setPhone(e.target.value)} required /></label><label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>{error && <b className="error">{error}</b>}<button disabled={loading}>{loading ? "Signing in…" : "Sign in"}</button></form></main>;
  const liveTrips = resources.trips.filter(t => ["BOARDING", "IN_TRANSIT"].includes(t.status)).length;
  return <div className="shell">
    <aside className={mobileNavOpen ? "sidebar open" : "sidebar"}>
      <div className="brand"><span className="mark mini">M</span><strong>{resources.sacco?.name ?? "SACCO OS"}</strong></div>
      <button className="nav-toggle" aria-expanded={mobileNavOpen} aria-controls="admin-navigation" onClick={() => setMobileNavOpen(open => !open)}>Menu</button>
      <span className="kicker side">OPERATIONS</span>
      <nav id="admin-navigation" aria-label="Main navigation">
        {navigationItems.filter(({ id }) => id !== "finance" || user.role === "SACCO_ADMIN").map(({ id, label }) => <a key={id} href={`#${id}`} className={activeSection === id ? "selected" : ""} aria-current={activeSection === id ? "location" : undefined} onClick={() => { setActiveSection(id); setMobileNavOpen(false); }}>{label}</a>)}
      </nav>
      <footer><small>{user.displayName}</small><small>{user.role.replace("_", " ")}</small><button className="link" onClick={signOut}>Sign out</button></footer>
    </aside>
    <main className="main">
      <header className="topbar">
        <div className="page-title"><span className="kicker">SACCO WORKSPACE</span><h1>{resources.sacco?.name ?? "Select your SACCO"}</h1><p>Operations overview · {new Date().toLocaleDateString("en-KE", { dateStyle: "long" })}</p></div>
        <div className="topbar-tools">
          <label className="workspace-field"><span className="sr-only">SACCO ID</span><input aria-label="SACCO ID" placeholder="SACCO ID" value={saccoId} onChange={event => setSaccoId(event.target.value)} /></label>
          <label className="global-search"><span aria-hidden="true">⌕</span><input ref={searchInput} aria-label="Search vehicles, routes, and trips" placeholder="Search operations…" value={searchTerm} onChange={event => setSearchTerm(event.target.value)} /><kbd>Ctrl K</kbd></label>
          <div className="notification-wrap"><button className="icon-button" aria-label="Open notifications" aria-expanded={notificationsOpen} onClick={() => setNotificationsOpen(open => !open)}>♧ {incidentsList.filter(i => i.status === "REPORTED").length > 0 ? `(${incidentsList.filter(i => i.status === "REPORTED").length})` : ""}</button>{notificationsOpen && <div className="notification-popover" role="status"><strong>Active Incidents ({incidentsList.filter(i => i.status === "REPORTED").length})</strong>{incidentsList.filter(i => i.status === "REPORTED").length ? <ul>{incidentsList.filter(i => i.status === "REPORTED").map(inc => <li key={inc.id}><small>{inc.category} ({inc.severity})</small><br />{inc.description}</li>)}</ul> : <p>No unresolved operational incidents.</p>}</div>}</div>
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
      <section id="overview" className={workspaceLoaded ? "dashboard-section" : "dashboard-section loading-hidden"}><section className="stats"><Stat label="Active vehicles" value={resources.vehicles.filter(v => v.active).length} total={resources.vehicles.length} ratio={resources.vehicles.length ? resources.vehicles.filter(v => v.active).length / resources.vehicles.length : null} /><Stat label="Network routes" value={resources.routes.filter(r => r.active).length} total={resources.routes.length} ratio={resources.routes.length ? resources.routes.filter(r => r.active).length / resources.routes.length : null} /><Stat label="Live trips" value={liveTrips} total={resources.trips.length} ratio={resources.trips.length ? liveTrips / resources.trips.length : null} /><Stat label="Fleet capacity" value={resources.vehicles.reduce((sum, v) => sum + v.capacity, 0)} total={null} note="Total seats across the registered fleet" /></section><section className="columns"><article className="card"><div className="card-head"><div><span className="kicker">FLEET REGISTER</span><h2>Vehicles</h2></div><span className="count">{visibleVehicles.length}</span></div>{visibleVehicles.length ? <div className="rows">{visibleVehicles.slice(0, 8).map(v => <div className="row" key={v.id}><span className="vehicle-icon">▰</span><div><strong>{v.fleetNumber}</strong><small>{v.plateNumber} · {v.capacity} seats</small></div><i className={v.active ? "on" : "off"}>{v.active ? "Operational" : "Inactive"}</i></div>)}</div> : <Empty text={query ? "No vehicles match this search." : "No vehicles registered for this SACCO."} />}</article><article className="card"><div className="card-head"><div><span className="kicker">OPERATIONS</span><h2>Trips</h2></div><span className="count">{visibleTrips.length}</span></div>{visibleTrips.length ? <div className="rows">{visibleTrips.slice(0, 8).map(t => <div className="row" key={t.id}><span className="trip-time">{new Date(t.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><div><strong>{t.status.replace("_", " ")}</strong><small>Vehicle {t.vehicleId.slice(0, 8)} · Driver {t.driverId.slice(0, 8)}</small></div><i className={t.status === "IN_TRANSIT" ? "on" : "neutral"}>{t.status === "IN_TRANSIT" ? "In progress" : "Scheduled"}</i></div>)}</div> : <Empty text={query ? "No trips match this search." : "No trips scheduled for this workspace."} />}</article></section></section>
      <section id="fleet" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">FLEET REGISTER</span><h2>Register any transit vehicle</h2></div></div><form className="manage-form" onSubmit={createVehicle}><label>Fleet number<input required value={vehicleDraft.fleetNumber} onChange={event => setVehicleDraft({ ...vehicleDraft, fleetNumber: event.target.value })} /></label><label>Number plate<input required value={vehicleDraft.plateNumber} onChange={event => setVehicleDraft({ ...vehicleDraft, plateNumber: event.target.value })} /></label><label>Vehicle class<select value={vehicleDraft.vehicleClass} onChange={event => { const vClass = event.target.value; const defaultCap = vClass === "SHUTTLE" ? "8" : vClass === "FOURTEEN_SEATER" ? "14" : vClass === "MINIBUS" ? "33" : "62"; setVehicleDraft({ ...vehicleDraft, vehicleClass: vClass, capacity: defaultCap }); }}><option value="FOURTEEN_SEATER">14-Seater Standard Matatu (Nissan/Toyota HiAce)</option><option value="MINIBUS">25-33 Seater Minibus (Rosa/Coaster/FRR)</option><option value="BUS">40-67 Seater Coach / Bus (Scania/Isuzu FSR/Hino)</option><option value="SHUTTLE">7-10 Seater Executive Shuttle (Noah/Voxy/Alphard)</option></select></label><label>Model / Body type<input placeholder="e.g. Isuzu FRR 33-seater" value={vehicleDraft.modelName} onChange={event => setVehicleDraft({ ...vehicleDraft, modelName: event.target.value })} /></label><label>Seat capacity<input required type="number" min="1" max="120" value={vehicleDraft.capacity} onChange={event => setVehicleDraft({ ...vehicleDraft, capacity: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add vehicle</button></form><div className="rows">{resources.vehicles.map(vehicle => <div className="row" key={vehicle.id}><span className="vehicle-icon">▰</span><div><strong>{vehicle.fleetNumber}</strong><small>{vehicle.plateNumber} · {vehicle.capacity} seats ({vehicle.vehicleClass?.replace("_", " ") ?? "Transit"}{vehicle.modelName ? ` · ${vehicle.modelName}` : ""})</small></div><span>{vehicle.assignments?.map(assignment => assignment.driver.user.displayName).join(", ") || "No driver assigned"}</span></div>)}</div></section>
      <section id="routes" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">ROUTES & FARES</span><h2>Manage routes</h2></div></div><form className="manage-form" onSubmit={createRoute}><label>Route name<input required value={routeDraft.name} onChange={event => setRouteDraft({ ...routeDraft, name: event.target.value })} /></label><label>Origin<input required value={routeDraft.origin} onChange={event => setRouteDraft({ ...routeDraft, origin: event.target.value })} /></label><label>Destination<input required value={routeDraft.destination} onChange={event => setRouteDraft({ ...routeDraft, destination: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add route</button></form><div className="rows">{resources.routes.map(route => <div className="row route-row" key={route.id}><div><strong>{route.name}</strong><small>{route.origin} → {route.destination}</small><small>{route.stages?.map(stage => `${stage.sequence}. ${stage.name}`).join(" · ") || "Add stages below"}</small></div><i className={route.active ? "on" : "off"}>{route.active ? "Active" : "Inactive"}</i></div>)}</div><div className="form-grid"><form className="manage-form" onSubmit={addStage}><h3>Add route stage</h3><label>Route<select required value={stageDraft.routeId} onChange={event => setStageDraft({ ...stageDraft, routeId: event.target.value })}><option value="">Select route</option>{resources.routes.map(route => <option value={route.id} key={route.id}>{route.name}</option>)}</select></label><label>Stage name<input required value={stageDraft.name} onChange={event => setStageDraft({ ...stageDraft, name: event.target.value })} /></label><label>Sequence<input required type="number" min="1" value={stageDraft.sequence} onChange={event => setStageDraft({ ...stageDraft, sequence: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Add stage</button></form><form className="manage-form" onSubmit={addFare}><h3>Set fare</h3><label>Route<select required value={fareDraft.routeId} onChange={event => setFareDraft({ ...fareDraft, routeId: event.target.value, fromStageId: "", toStageId: "" })}><option value="">Select route</option>{resources.routes.map(route => <option value={route.id} key={route.id}>{route.name}</option>)}</select></label><label>Pickup<select required value={fareDraft.fromStageId} onChange={event => setFareDraft({ ...fareDraft, fromStageId: event.target.value })}><option value="">Select pickup</option>{selectedFareRoute?.stages?.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label><label>Destination<select required value={fareDraft.toStageId} onChange={event => setFareDraft({ ...fareDraft, toStageId: event.target.value })}><option value="">Select destination</option>{selectedFareRoute?.stages?.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label><label>Fare (KES)<input required type="number" min="0.01" step="0.01" value={fareDraft.amount} onChange={event => setFareDraft({ ...fareDraft, amount: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId}>Save fare</button></form></div></section>
      <section id="radar" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"} aria-label="Fleet GPS radar">
        <div className="card-head"><div><span className="kicker">DRIVER GPS REPORTS</span><h2>Fleet GPS Radar</h2></div><span className="fresh">{radarUpdatedAt ? `Checked ${new Date(radarUpdatedAt).toLocaleTimeString("en-KE")} · polls every 30s` : "GPS status unavailable"}</span></div>
        <Suspense fallback={<p role="status">Loading Leaflet map…</p>}>
          <LiveLeafletMap
            title="Live fleet map"
            items={mapItems}
            saccoId={resources.sacco?.id ?? ""}
            apiBaseUrl={import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8080"}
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
                  <p><strong>Driver:</strong> {item.driver.name} ({item.driver.phone})</p>
                </div>
              </div>;
            })}
          </div>
        ) : <Empty text={radarError ? "Fleet GPS data could not be loaded." : "No active trips currently have GPS records for this SACCO."} />}
      </section>
      <section id="trips" className={workspaceLoaded ? "card dashboard-section" : "card dashboard-section loading-hidden"}><div className="card-head"><div><span className="kicker">TRIP SCHEDULE</span><h2>Schedule a trip</h2></div></div><form className="manage-form" onSubmit={createTrip}><label>Route<select required value={tripDraft.routeId} onChange={event => setTripDraft({ ...tripDraft, routeId: event.target.value })}><option value="">Select route</option>{resources.routes.map(route => <option key={route.id} value={route.id}>{route.name}</option>)}</select></label><label>Vehicle<select required value={tripDraft.vehicleId} onChange={event => { const vehicleId = event.target.value; const vehicle = resources.vehicles.find(item => item.id === vehicleId); setTripDraft({ ...tripDraft, vehicleId, driverId: vehicle?.assignments?.[0]?.driverId ?? "" }); }}><option value="">Select vehicle</option>{resources.vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.fleetNumber} · {vehicle.plateNumber}</option>)}</select></label><label>Assigned driver<select required value={tripDraft.driverId} onChange={event => setTripDraft({ ...tripDraft, driverId: event.target.value })}><option value="">Select driver</option>{assignedDrivers.map(assignment => <option key={assignment.driverId} value={assignment.driverId}>{assignment.driver.user.displayName}</option>)}</select></label><label>Departure time<input required type="datetime-local" value={tripDraft.scheduledAt} onChange={event => setTripDraft({ ...tripDraft, scheduledAt: event.target.value })} /></label><button disabled={loading || !workspaceLoaded || !saccoId || assignedDrivers.length === 0}>Schedule trip</button></form><p className="muted">{assignedDrivers.length === 0 ? "Choose a vehicle with an assigned driver. Driver assignments are managed by your platform administrator." : "Only drivers already assigned to the selected vehicle can be scheduled."}</p></section>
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
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Time</th><th>Severity</th><th>Category</th><th>Vehicle</th><th>Status</th><th>Description</th></tr></thead><tbody>{incidentsList.map(inc => <tr key={inc.id}><td>{new Date(inc.createdAt).toLocaleString("en-KE")}</td><td><span className={`status-pill ${inc.severity.toLowerCase()}`}>{inc.severity}</span></td><td>{inc.category}</td><td>{inc.vehicle?.plateNumber ?? "—"}</td><td><span className="badge">{inc.status}</span></td><td>{inc.description}</td></tr>)}</tbody></table></div>
        ) : <Empty text="No active incidents reported for this SACCO." />}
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
                <button type="button" className="link" onClick={() => setSelectedManifest(null)}>✕ Close</button>
              </div>
              <p><strong>Total passengers:</strong> {selectedManifest.summary.totalPassengers} ({selectedManifest.summary.totalSeatsBooked}/{selectedManifest.summary.capacity} seats confirmed)</p>
              {selectedManifest.passengers.length > 0 ? (
                <table className="data-table">
                  <thead><tr><th>Ref</th><th>Passenger</th><th>Phone</th><th>Seats</th><th>Boarding</th><th>Alighting</th><th>Source</th></tr></thead>
                  <tbody>
                    {selectedManifest.passengers.map(p => (
                      <tr key={p.bookingReference}><td><code>{p.bookingReference}</code></td><td>{p.passengerName}</td><td>{p.passengerPhone}</td><td>{p.seats}</td><td>{p.fromStage}</td><td>{p.toStage}</td><td><span className="badge">{p.source}</span></td></tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">No confirmed passengers on this trip yet.</p>
              )}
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
export default App;
