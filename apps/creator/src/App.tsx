import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { ApiClientError, MatatuApiClient } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { FleetRadarItem, MpesaProbeResult, PaymentsReadiness, PlatformOverview, RatingsResponse, RouteSummary, SaccoOperationsSummary, SaccoSummary, TripSummary, UserSummary, VehicleSummary } from "@matatu/shared-types";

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
  useEffect(() => { if (user) void refreshOverview(); }, [user]);
  useEffect(() => { if (user) void refreshPaymentsIntegration(); }, [user]);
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

  async function checkMpesaCredentials() {
    setProbing(true); setMpesaProbe(null); setProbeError(null);
    try {
      const result = await api.probeMpesaCredentials();
      setMpesaProbe(result);
    } catch (cause) {
      setProbeError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "The credential check could not reach the platform API");
    } finally {
      setProbing(false);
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
    sessionStorage.removeItem("matatu_access_token");
    api.setToken(undefined);
    setUser(null); setSacco(null); setVehicles([]); setRoutes([]); setTrips([]); setSaccoStats(null); setFleetRadar([]); setMapError(null); setRatings(null); setOverview(null); setOverviewError(null); setPaymentsReadiness(null); setPaymentsStatus("idle"); setPaymentsError(null); setMpesaProbe(null); setProbeError(null); setProbing(false);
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
      <nav><a href="#businesses" className="active">Businesses</a><a href="#overview">Selected workspace</a><a href="#sacco">SACCO detail</a><a href="#integration">Payments</a><a href="#support">Settings & help</a></nav>
      <div className="side-footer"><span className="pulse" /> API {apiStatus}<button className="ghost" onClick={() => { sessionStorage.removeItem("matatu_access_token"); api.setToken(undefined); setUser(null); }}>Sign out</button></div>
    </aside>
    <main className="content">
      <header>
        <div><p className="eyebrow">{new Date().toLocaleDateString("en-KE", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p><h1>Good morning, {user.displayName}</h1><p className="muted">Your network overview is ready.</p></div>
        <div className="user-chip"><span>{user.displayName.slice(0, 1).toUpperCase()}</span><div><strong>{user.displayName}</strong><small>{isCreator ? "Platform creator" : user.role}</small></div></div>
      </header>
      <section id="businesses" className="portfolio">
        <div className="portfolio-head">
          <div><p className="eyebrow">PLATFORM OVERSIGHT</p><h2>All businesses</h2></div>
          <div className="portfolio-actions">
            <button className="ghost" onClick={() => void refreshOverview()} disabled={overviewLoading}>{overviewLoading ? "Refreshing…" : "Refresh"}</button>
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
                  <td><button className="primary" onClick={() => { setSaccoId(row.id); void loadSacco(row.id); }}>Open workspace</button></td>
                </tr>)}
              </tbody>
            </table>
          </div>
          <p className="muted portfolio-foot">Aggregated {new Date(overview.generatedAt).toLocaleString("en-KE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })} from live records · opening a business loads its full workspace below. Creator oversight spans every business regardless of plan.</p>
        </>}
        {!overview && !overviewLoading && !overviewError && <div className="empty">No businesses are registered on the platform yet.</div>}
        {overviewLoading && !overview && <p role="status" className="muted">Loading businesses…</p>}
      </section>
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
          {sacco && ratings && ratings.overall.count > 0 && (() => { const max = Math.max(...ratings.overall.distribution.map(d => d.count), 1); return (
            <div className="quality-card">
              <div className="panel-head"><div><p className="eyebrow">SERVICE QUALITY</p><h2>Passenger ratings</h2></div><span className="tag">{ratings.overall.count} rating{ratings.overall.count === 1 ? "" : "s"}</span></div>
              <div className="quality-score"><strong>{ratings.overall.average.toFixed(2)}</strong><span className="quality-stars" aria-label={`Average ${ratings.overall.average.toFixed(1)} out of 5 stars`}>{"★".repeat(Math.round(ratings.overall.average))}{"☆".repeat(5 - Math.round(ratings.overall.average))}</span><small>average passenger rating across this network</small></div>
              <ul className="quality-bars">{[...ratings.overall.distribution].reverse().map(d => <li key={d.stars}><span>{d.stars}★</span><i style={{ width: `${(d.count / max) * 100}%` }} /><b>{d.count}</b></li>)}</ul>
              <p className="muted">Ratings are submitted by confirmed passengers after a completed trip · updated {new Date(ratings.generatedAt).toLocaleString("en-KE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}.</p>
            </div>
          ); })()}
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
      <section id="integration" className="integration-panel" aria-labelledby="integration-title">
        <div className="integration-heading">
          <div><p className="eyebrow">PLATFORM CONFIGURATION</p><h2 id="integration-title">M-Pesa integration</h2></div>
          <div className="integration-actions">
            <button className="ghost" onClick={() => void refreshPaymentsIntegration()} disabled={paymentsStatus === "loading"}>{paymentsStatus === "loading" ? "Refreshing…" : "Refresh status"}</button>
            <button onClick={() => void checkMpesaCredentials()} disabled={probing || paymentsStatus !== "idle"} title="Requests a Daraja OAuth token only — no payment is made and no money moves.">{probing ? "Checking…" : "Check credentials"}</button>
          </div>
        </div>
        <p className="muted">Platform-wide M-Pesa configuration. It reports which credentials are set and whether callbacks use HTTPS — never the secret values. Customer payments settle only once Safaricom can reach a public HTTPS callback.</p>
        {paymentsError && <p className="error" role="alert">{paymentsError}. Integration status requires a platform creator session.</p>}
        {paymentsStatus === "loading" && !paymentsReadiness && <p role="status" className="muted">Checking M-Pesa configuration…</p>}
        {paymentsReadiness && (
          <>
            <div className="integration-status">
              <StatusRow ok={paymentsReadiness.stk.configured} label="Customer payments (STK push)" detail={paymentsReadiness.stk.configured ? "Consumer key, secret, short code, passkey and callback are all set" : `Missing: ${["Consumer key", "Consumer secret", "Short code", "Passkey", "Callback URL"].filter((_, i) => ![paymentsReadiness.stk.consumerKey, paymentsReadiness.stk.consumerSecret, paymentsReadiness.stk.shortCode, paymentsReadiness.stk.passkey, paymentsReadiness.stk.callbackUrl][i]).join(", ")}`} />
              <StatusRow ok={paymentsReadiness.stk.callbackUrlSecure} warn={!paymentsReadiness.stk.callbackUrlSecure && paymentsReadiness.stk.callbackUrl} label="Payment callback is HTTPS" detail={paymentsReadiness.stk.callbackUrlSecure ? "Safaricom can reach the callback securely" : "Safaricom requires a public HTTPS callback — use a tunnel or deploy behind TLS"} />
              <StatusRow ok={paymentsReadiness.callback.tokenConfigured} label="Callback security token" detail={paymentsReadiness.callback.tokenConfigured ? "Incoming callbacks are authenticated" : "Set MPESA_CALLBACK_TOKEN so callbacks can be verified"} />
              <StatusRow ok={paymentsReadiness.b2c.configured} label="Payouts (B2C)" detail={paymentsReadiness.b2c.configured ? "Initiator, security credential and result/timeout URLs are set" : `Missing: ${["Initiator name", "Security credential", "Result URL", "Timeout URL"].filter((_, i) => ![paymentsReadiness.b2c.initiatorName, paymentsReadiness.b2c.securityCredential, paymentsReadiness.b2c.resultUrl, paymentsReadiness.b2c.queueTimeoutUrl][i]).join(", ")}`} />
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

function StatusRow({ ok, label, detail, warn = false }: { ok: boolean; label: string; detail: string; warn?: boolean }) {
  const state = ok ? "ok" : warn ? "warn" : "bad";
  const glyph = ok ? "✓" : warn ? "!" : "✕";
  return <div className={`status-row ${state}`}><span className="status-dot" aria-hidden="true">{glyph}</span><span className="sr-only">{state === "ok" ? "Ready" : state === "warn" ? "Warning" : "Action needed"}: </span><div><strong>{label}</strong><p>{detail}</p></div></div>;
}

function formatKes(minor: number, currency = "KES") {
  return new Intl.NumberFormat("en-KE", { style: "currency", currency }).format((minor ?? 0) / 100);
}

export default App;
