import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { ApiClientError, MatatuApiClient } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { FleetRadarItem, RouteSummary, SaccoOperationsSummary, SaccoSummary, TripSummary, UserSummary, VehicleSummary } from "@matatu/shared-types";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }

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
  const [mapError, setMapError] = useState<string | null>(null);
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [apiStatus, setApiStatus] = useState("checking");

  const isCreator = useMemo(() => user?.role === "CREATOR", [user]);

  useEffect(() => {
    document.documentElement.dataset.depthMode = depthMode;
    localStorage.setItem("matatu-os-depth-mode", depthMode);
  }, [depthMode]);
  useEffect(() => { void api.health().then(() => setApiStatus("online")).catch(() => setApiStatus("offline")); }, []);
  useEffect(() => {
    const token = sessionStorage.getItem("matatu_access_token");
    if (!token) return;
    api.setToken(token);
    void api.me().then(profile => {
      if (profile.role !== "CREATOR") { signOut(); setError("Use a platform creator account to access this app."); return; }
      setUser(profile);
    }).catch(() => { sessionStorage.removeItem("matatu_access_token"); api.setToken(undefined); });
  }, []);
  useEffect(() => { if (user && saccoId) void loadSacco(saccoId); }, [user]);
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
      api.setToken(result.accessToken); sessionStorage.setItem("matatu_access_token", result.accessToken); setUser(result.user);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to sign in"); }
    finally { setLoading(false); }
  }

  async function loadSacco(id: string) {
    setError(null); setLoading(true);
    setFleetRadar([]); setMapError(null);
    try {
      const [profile, vehicleList, routeList, tripList, summary] = await Promise.all([
        api.sacco(id),
        api.vehicles(id),
        api.routes(id),
        api.trips(id),
        api.saccoSummary(id).catch(() => null)
      ]);
      setSacco(profile); setVehicles(vehicleList); setRoutes(routeList); setTrips(tripList); setSaccoStats(summary); setSaccoId(id);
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
    sessionStorage.removeItem("matatu_access_token");
    api.setToken(undefined);
    setUser(null); setSacco(null); setVehicles([]); setRoutes([]); setTrips([]); setSaccoStats(null); setFleetRadar([]); setMapError(null);
  }

  if (!user) return <main className="auth-shell"><section className="auth-card"><div className="brand-mark">M</div><p className="eyebrow">MATATU OS · CREATOR</p><h1>Operate Kenya’s transit network with clarity.</h1><p className="muted">Secure access to fleet, SACCO, trip and payment operations.</p><form onSubmit={login}><label>Phone<input value={phone} onChange={e => setPhone(e.target.value)} placeholder="+254 7xx xxx xxx" required /></label><label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>{error && <p className="error">{error}</p>}<button disabled={loading}>{loading ? "Signing in…" : "Sign in to console"}</button></form><small className={`status ${apiStatus}`}>API {apiStatus}</small></section></main>;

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
      <nav><a href="#overview" className="active">Overview</a><a href="#sacco">SACCO workspace</a><a href="#support">Settings & help</a></nav>
      <div className="side-footer"><span className="pulse" /> API {apiStatus}<button className="ghost" onClick={() => { sessionStorage.removeItem("matatu_access_token"); api.setToken(undefined); setUser(null); }}>Sign out</button></div>
    </aside>
    <main className="content">
      <header>
        <div><p className="eyebrow">{new Date().toLocaleDateString("en-KE", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p><h1>Good morning, {user.displayName}</h1><p className="muted">Your network overview is ready.</p></div>
        <div className="user-chip"><span>{user.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{user.displayName}</strong><small>{isCreator ? "Platform creator" : user.role}</small></div></div>
      </header>
      <section id="overview" className="metric-grid">
        <Metric label="Active trips" value={String(liveTrips)} note={`${trips.length} trips in selected SACCO`} />
        <Metric label="Operational vehicles" value={String(vehicles.filter(vehicle => vehicle.active).length)} note={`${vehicles.length} vehicles registered`} />
        <Metric label="Active routes" value={String(routes.filter(route => route.active).length)} note={`${routes.length} routes registered`} />
        <Metric label="Verified collections" value={verifiedTotal} note={`${saccoStats?.counts.verifiedTransactions ?? 0} verified payments`} />
      </section>
      <section id="sacco" className="workspace">
        <div className="panel">
          <div className="panel-head"><div><p className="eyebrow">NETWORK ACCESS</p><h2>SACCO workspace</h2></div><span className="tag">Authoritative data</span></div>
          <p className="muted">Select a SACCO to load its profile, fleet, routes and trips.</p>
          <div className="sacco-actions"><input value={saccoId} onChange={event => setSaccoId(event.target.value)} placeholder="SACCO ID" /><button onClick={() => { if (saccoId.trim()) void loadSacco(saccoId.trim()); }} disabled={!saccoId.trim()}>Load workspace</button></div>
          {sacco ? <div className="sacco-card"><strong>{sacco.name}</strong><span>{sacco.registration}</span><small>{sacco.active ? "Active" : "Inactive"}</small></div> : <div className="empty">Enter a SACCO ID to load its live workspace data.</div>}
          {sacco && <dl className="workspace-facts"><div><dt>Fleet</dt><dd>{vehicles.length}</dd></div><div><dt>Routes</dt><dd>{routes.length}</dd></div><div><dt>Trips</dt><dd>{trips.length}</dd></div></dl>}
          {error && <p className="error">{error}</p>}
        </div>
        <div className="panel creator-map-panel">
          <Suspense fallback={<p role="status">Loading Leaflet map…</p>}>
            <LiveLeafletMap
              title="Live fleet map"
              items={mapItems}
              saccoId={sacco?.id ?? ""}
              apiBaseUrl={apiBaseUrl}
              token={sessionStorage.getItem("matatu_access_token") ?? ""}
              emptyMessage="No active fleet trips are currently reporting GPS."
              tileUrl={import.meta.env.VITE_MAP_TILE_URL}
              tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
            />
          </Suspense>
          {mapError && <p className="error" role="alert">GPS refresh failed: {mapError}. Showing the last known positions where available.</p>}
        </div>
      </section>
      <section id="support" className="support-panel" aria-labelledby="support-title">
        <div className="support-heading"><span className="eyebrow">PREFERENCES & GUIDANCE</span><h2 id="support-title">Settings & help</h2></div>
        <div className="support-grid">
          <div className="support-card"><label htmlFor="depth-mode">Interface depth</label><select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}><option value="standard">Standard</option><option value="enhanced">Enhanced 3D depth</option></select><p>Enhanced depth adds stronger layered surfaces and elevation. Your device’s reduced-motion preference is respected.</p></div>
          <div className="support-card"><strong>Signed-in account</strong><p>{user.displayName} · {user.role.replace("_", " ")}</p><p>Use the SACCO workspace field to load network data. Only the data permitted by your platform role is returned.</p></div>
        </div>
        <div className="help-list">
          <details><summary>Why is the fleet map unavailable?</summary><p>The backend currently provides operations and trip data, not a geographic map view. The panel won’t invent vehicle positions.</p></details>
          <details><summary>Why are payment totals limited?</summary><p>The overview shows verified collections available from the API. It is not a complete reconciliation or daily operations report.</p></details>
          <details><summary>Need access to a SACCO?</summary><p>Enter its SACCO ID in the workspace field. If access is denied, ask a platform administrator to verify your role and membership.</p></details>
        </div>
      </section>
    </main>
  </div>;
}

function Metric({ label, value, note }: { label: string; value: string; note: string }) { return <article className="metric"><span>{label}</span><strong>{value}</strong><small>{note}</small></article>; }

export default App;
