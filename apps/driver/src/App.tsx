import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ApiClientError, MatatuApiClient } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { BoardingVerification, RatingsResponse, TripManifest, TripStatus, TripSummary, UserSummary } from "@matatu/shared-types";
import { countQueued, enqueueBreadcrumb, flushQueue, purgeTripQueue, type QueuedBreadcrumb } from "./offlineQueue.js";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
const transitions: Partial<Record<TripStatus, { label: string; next: "BOARDING" | "IN_TRANSIT" | "COMPLETED" }>> = { SCHEDULED: { label: "Start boarding", next: "BOARDING" }, BOARDING: { label: "Start trip", next: "IN_TRANSIT" }, IN_TRANSIT: { label: "Complete trip", next: "COMPLETED" } };

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [user, setUser] = useState<UserSummary | null>(null); const [trips, setTrips] = useState<TripSummary[]>([]); const [active, setActive] = useState<TripSummary | null>(null); const [saccoId, setSaccoId] = useState(import.meta.env.VITE_SACCO_ID ?? "");
  const [phone, setPhone] = useState(""); const [password, setPassword] = useState(""); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false); const [gps, setGps] = useState<"off" | "fresh" | "error">("off"); const watch = useRef<number | null>(null);
  const [position, setPosition] = useState<{ tripId: string; latitude: number; longitude: number; recordedAt: string } | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [manifest, setManifest] = useState<TripManifest | null>(null);
  const [manifestVersion, setManifestVersion] = useState(0);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [boardingCode, setBoardingCode] = useState("");
  const [boardingSeats, setBoardingSeats] = useState("");
  const [boardingBusy, setBoardingBusy] = useState(false);
  const [boardingError, setBoardingError] = useState<string | null>(null);
  const [boardingResult, setBoardingResult] = useState<BoardingVerification | null>(null);
  const [ratings, setRatings] = useState<RatingsResponse | null>(null);
  const [ratingsVersion, setRatingsVersion] = useState(0);
  const [ratingsLoading, setRatingsLoading] = useState(false);
  const flushing = useRef(false);
  const activeContext = useRef<{ tripId: string; saccoId: string } | null>(null);
  useEffect(() => {
    document.documentElement.dataset.depthMode = depthMode;
    localStorage.setItem("matatu-os-depth-mode", depthMode);
  }, [depthMode]);
  useEffect(() => {
    activeContext.current = active?.status === "IN_TRANSIT" && saccoId ? { tripId: active.id, saccoId } : null;
  }, [active, saccoId]);
  useEffect(() => {
    if (!user || !active || !saccoId) { setManifest(null); return; }
    let cancelled = false;
    setManifestLoading(true); setManifestError(null);
    api.tripManifest(saccoId, active.id)
      .then(result => { if (!cancelled) setManifest(result); })
      .catch(cause => { if (!cancelled) setManifestError(cause instanceof ApiClientError ? cause.message : "Unable to load the passenger manifest"); })
      .finally(() => { if (!cancelled) setManifestLoading(false); });
    return () => { cancelled = true; };
  }, [user, active?.id, saccoId, manifestVersion]);
  useEffect(() => { setBoardingResult(null); setBoardingError(null); setBoardingCode(""); setBoardingSeats(""); }, [active?.id]);
  useEffect(() => {
    if (!user || !saccoId) { setRatings(null); return; }
    let cancelled = false;
    setRatingsLoading(true);
    api.myDriverRatings(saccoId)
      .then(result => { if (!cancelled) setRatings(result); })
      .catch(() => { if (!cancelled) setRatings(null); })
      .finally(() => { if (!cancelled) setRatingsLoading(false); });
    return () => { cancelled = true; };
  }, [user, saccoId, ratingsVersion]);
  useEffect(() => {
    const flushCurrent = () => { const context = activeContext.current; if (context) void flushTripQueue(context.tripId, context.saccoId); };
    window.addEventListener("online", flushCurrent);
    const interval = window.setInterval(flushCurrent, 30_000);
    return () => { window.removeEventListener("online", flushCurrent); window.clearInterval(interval); };
  }, []);
  useEffect(() => { const token = sessionStorage.getItem("matatu_driver_token"); if (!token) return; api.setToken(token); void api.me().then(profile => { if (profile.role !== "DRIVER") { signOut(); setError("Use a driver account to access this app."); return; } setUser(profile); const id = import.meta.env.VITE_SACCO_ID ?? profile.memberships.find(m => m.status === "ACTIVE")?.saccoId; if (id) { setSaccoId(id); void loadTrips(id); } }).catch(signOut); return () => { if (watch.current !== null) navigator.geolocation?.clearWatch(watch.current); }; }, []);
  async function loadTrips(id: string) { setLoading(true); setError(null); try { const result = await api.trips(id); setTrips(result); const selected = result.find(t => t.status === "IN_TRANSIT") ?? result.find(t => t.id === active?.id) ?? result[0] ?? null; setActive(selected); for (const trip of result) { if (trip.status === "IN_TRANSIT") void flushTripQueue(trip.id, id); else void purgeTripQueue(trip.id); } if (selected?.status === "IN_TRANSIT") { startGps(selected, id); setQueuedCount(await countQueued(selected.id)); } else if (watch.current !== null) { navigator.geolocation?.clearWatch(watch.current); watch.current = null; setGps("off"); setQueuedCount(0); } } catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to load assigned trips"); } finally { setLoading(false); } }
  async function login(event: React.FormEvent) { event.preventDefault(); setLoading(true); setError(null); try { const result = await api.login(phone, password); if (result.user.role !== "DRIVER") throw new Error("Use a driver account to access this app."); api.setToken(result.accessToken); sessionStorage.setItem("matatu_driver_token", result.accessToken); const profile = await api.me(); setUser(profile); const id = import.meta.env.VITE_SACCO_ID ?? profile.memberships.find(m => m.status === "ACTIVE")?.saccoId; if (!id) throw new Error("No active SACCO membership is assigned to this driver"); setSaccoId(id); await loadTrips(id); } catch (cause) { setError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to sign in"); } finally { setLoading(false); } }
  function signOut() { if (watch.current !== null) navigator.geolocation?.clearWatch(watch.current); sessionStorage.removeItem("matatu_driver_token"); api.setToken(undefined); setUser(null); setActive(null); setTrips([]); setPosition(null); setQueuedCount(0); setQueueNotice(null); setQueueBusy(false); setManifest(null); setManifestError(null); setBoardingResult(null); setBoardingError(null); setRatings(null); setRatingsLoading(false); }
  async function changeStatus(next: "BOARDING" | "IN_TRANSIT" | "COMPLETED") {
    if (!active) return;
    setLoading(true); setError(null);
    try {
      if (next === "COMPLETED") {
        const flushed = await flushTripQueue(active.id, saccoId);
        if (flushed.remaining > 0) {
          await purgeTripQueue(active.id);
          setQueueNotice(`${flushed.remaining} queued GPS point${flushed.remaining === 1 ? "" : "s"} could not be uploaded before completion and were discarded.`);
        }
        setQueuedCount(0);
      }
      const updated = await api.updateTripStatus(saccoId, active.id, next);
      setActive(updated);
      setTrips(items => items.map(item => item.id === updated.id ? updated : item));
      setManifestVersion(value => value + 1);
      if (next === "IN_TRANSIT") { startGps(updated, saccoId); setQueuedCount(await countQueued(updated.id)); }
      if (next === "COMPLETED" && watch.current !== null) { navigator.geolocation?.clearWatch(watch.current); watch.current = null; setGps("off"); setPosition(null); }
    } catch (cause) {
      setError(cause instanceof ApiClientError ? cause.message : "Trip update failed");
    } finally {
      setLoading(false);
    }
  }
  async function verifyBoarding(event: React.FormEvent) {
    event.preventDefault();
    if (!active || !saccoId) return;
    setBoardingBusy(true); setBoardingError(null); setBoardingResult(null);
    try {
      const seatNumbers = boardingSeats.split(",").map(value => Number(value.trim())).filter(value => Number.isInteger(value) && value > 0);
      const result = await api.verifyBoardingPass(saccoId, active.id, { token: boardingCode.trim(), ...(seatNumbers.length ? { seatNumbers } : {}) });
      setBoardingResult(result);
      setBoardingCode(""); setBoardingSeats("");
      setManifestVersion(value => value + 1);
    } catch (cause) {
      setBoardingError(cause instanceof ApiClientError ? cause.message : "Unable to verify the boarding pass");
    } finally {
      setBoardingBusy(false);
    }
  }
  async function flushTripQueue(tripId: string, workspaceId: string) {    if (flushing.current) return { sent: 0, remaining: await countQueued(tripId) };
    flushing.current = true; setQueueBusy(true);
    try {
      const result = await flushQueue(tripId, async items => { await api.reportLocationBatch(workspaceId, tripId, items); });
      if (activeContext.current?.tripId === tripId) setQueuedCount(result.remaining);
      if (result.sent > 0) setQueueNotice(`${result.sent} queued GPS point${result.sent === 1 ? "" : "s"} uploaded.`);
      return result;
    } finally {
      flushing.current = false; setQueueBusy(false);
    }
  }
  function startGps(trip: TripSummary, workspaceId: string) {
    if (!navigator.geolocation) { setGps("error"); setError("This device does not provide browser GPS."); return; }
    if (watch.current !== null) navigator.geolocation.clearWatch(watch.current);
    void flushTripQueue(trip.id, workspaceId);

    watch.current = navigator.geolocation.watchPosition(position => {
      setGps("fresh");
      setPosition({ tripId: trip.id, latitude: position.coords.latitude, longitude: position.coords.longitude, recordedAt: new Date(position.timestamp).toISOString() });
      const breadcrumb: QueuedBreadcrumb = {
        clientEventId: crypto.randomUUID(),
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracyM: position.coords.accuracy,
        recordedAt: new Date(position.timestamp).toISOString()
      };

      api.reportLocation(workspaceId, trip.id, breadcrumb)
        .then(async () => {
          const pending = await countQueued(trip.id);
          if (pending > 0) void flushTripQueue(trip.id, workspaceId);
          else if (activeContext.current?.tripId === trip.id) setQueuedCount(0);
        })
        .catch(async () => {
          await enqueueBreadcrumb(trip.id, breadcrumb);
          if (activeContext.current?.tripId === trip.id) setQueuedCount(await countQueued(trip.id));
          setGps("error");
        });
    }, () => { setGps("error"); }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
  }
  if (!user) return <main className="auth"><form onSubmit={login} className="login"><span className="mark">M</span><span className="kicker">DRIVER APP</span><h1>Move people safely.</h1><p>Sign in to view only the trips assigned to you.</p><label>Phone<input value={phone} onChange={e => setPhone(e.target.value)} required /></label><label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>{error && <b className="error">{error}</b>}<button disabled={loading}>{loading ? "Signing in…" : "Sign in"}</button></form></main>;
  const action = active ? transitions[active.status] : undefined;
  const activeTripCount = trips.filter(trip => trip.status === "BOARDING" || trip.status === "IN_TRANSIT").length;
  const nextTrip = trips.filter(trip => trip.status === "SCHEDULED").sort((first, second) => Date.parse(first.scheduledAt) - Date.parse(second.scheduledAt))[0];
  const mapItems: LiveTripMapItem[] = active?.status === "IN_TRANSIT" ? [{
    tripId: active.id,
    status: active.status,
    route: { name: "Your assigned trip" },
    vehicle: { fleetNumber: "Your assigned vehicle" },
    location: position?.tripId === active.id ? { latitude: position.latitude, longitude: position.longitude, recordedAt: position.recordedAt } : null,
    isFresh: gps === "fresh" && position?.tripId === active.id
  }] : [];
  return <div className="driver-shell">
    <div className="driver-topbar">
      <a className="driver-brand" href="#driver-dashboard"><span>M</span> MATATU <strong>DRIVER</strong></a>
      <div className="driver-topbar-actions">
        <div className="connection"><span className="dot" /> Online <span className={`gps ${gps}`}>● GPS {gps === "fresh" ? "fresh" : gps === "error" ? "needs attention" : "standby"}</span></div>
        <span className="driver-avatar" aria-label={`Signed in as ${user.displayName}`}>{user.displayName.slice(0, 1).toUpperCase()}</span>
      </div>
    </div>
    <main className="mobile driver-dashboard" id="driver-dashboard">
      <header className="driver-page-heading"><div><span className="kicker">YOUR OPERATIONS</span><h1>Karibu, {user.displayName.split(" ")[0]}</h1><p>Stay focused on your assignment and keep your dispatcher informed.</p></div><button className="text-button" onClick={signOut}>Sign out</button></header>
      {error && <div className="error-box" role="alert">{error}</div>}
      <section className="driver-stats" aria-label="Assigned trip summary">
        <article className="driver-stat"><span>Assigned trips</span><strong>{trips.length}</strong><small>Trips returned for your account</small></article>
        <article className="driver-stat"><span>In progress</span><strong>{activeTripCount}</strong><small>Boarding or in transit</small></article>
        <article className="driver-stat"><span>GPS reporting</span><strong>{gps === "fresh" ? "Live" : gps === "error" ? "Check" : "Standby"}</strong><small>{queuedCount > 0 ? `${queuedCount} point${queuedCount === 1 ? "" : "s"} queued for upload` : gps === "fresh" ? "Recent location received" : gps === "error" ? "Permission or network needs attention" : "Starts during an in-transit trip"}</small></article>
        <article className="driver-stat"><span>Next departure</span><strong>{nextTrip ? new Date(nextTrip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" }) : "—"}</strong><small>{nextTrip ? "Scheduled assignment" : "No scheduled trip"}</small></article>
      </section>
      <section className="driver-layout">
        <div className="driver-primary">
          <section className="driver-panel assigned-panel">
            <div className="section-head"><div><span className="kicker">YOUR DUTY</span><h2>Assigned trip</h2></div><button className="refresh" aria-label="Refresh assigned trips" onClick={() => void loadTrips(saccoId)} disabled={loading}>↻</button></div>
            {active ? <article className="trip-card"><div className="trip-top"><span className={`state ${active.status.toLowerCase()}`}>{active.status.replace("_", " ")}</span><span className="trip-id">#{active.id.slice(0, 8)}</span></div><h2>Trip assignment</h2><p className="muted">Vehicle <strong>{active.vehicleId.slice(0, 8)}</strong> · Scheduled {new Date(active.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</p>{action && <button className="primary" onClick={() => void changeStatus(action.next)} disabled={loading}>{loading ? "Updating…" : action.label}<span>→</span></button>}{active.status === "COMPLETED" && <div className="completed">✓ Trip completed. Drive safely.</div>}</article> : <div className="empty">{loading ? "Loading assigned trips…" : "No trips are assigned to you yet."}</div>}
          </section>
          <section className="driver-panel manifest-panel">
            <div className="section-head"><div><span className="kicker">PASSENGER MANIFEST</span><h2>Who is on board</h2></div><button className="refresh" aria-label="Refresh passenger manifest" onClick={() => setManifestVersion(value => value + 1)} disabled={manifestLoading || !active}>↻</button></div>
            {manifestError && <div className="error-box" role="alert">{manifestError}</div>}
            {manifest ? <>
              <p className="manifest-summary">{manifest.passengers.length} booking{manifest.passengers.length === 1 ? "" : "s"} · {manifest.summary.totalBoardedSeats}/{manifest.summary.totalSeatsBooked} seats boarded · {manifest.vehicle.plateNumber}</p>
              {manifest.passengers.length ? <ul className="manifest-list">{manifest.passengers.map(passenger => <li key={passenger.bookingReference} className={passenger.boardingStatus === "BOARDED" ? "boarded" : ""}><div><strong>{passenger.passengerName}</strong><small>{passenger.seatNumbers.length ? `Seat${passenger.seatNumbers.length > 1 ? "s" : ""} ${passenger.seatNumbers.join(", ")}` : `${passenger.seats} seat${passenger.seats === 1 ? "" : "s"}`} · {passenger.fromStage} → {passenger.toStage}</small></div><span className={`manifest-state ${passenger.boardingStatus.toLowerCase()}`}>{passenger.boardingStatus.replace("_", " ")}</span></li>)}</ul> : <div className="empty">{manifestLoading ? "Loading passengers…" : "No confirmed passengers yet."}</div>}
              <form className="manifest-verify" onSubmit={event => void verifyBoarding(event)}>
                <span className="kicker">VERIFY BOARDING PASS</span>
                <p className="manifest-hint">Paste the code from the passenger ticket. Verification works while the trip is boarding or in transit.</p>
                <label>Boarding code<input value={boardingCode} onChange={event => setBoardingCode(event.target.value)} placeholder="matatu1.…" autoComplete="off" required /></label>
                <label>Seat numbers (optional)<input value={boardingSeats} onChange={event => setBoardingSeats(event.target.value)} placeholder="e.g. 3, 4" autoComplete="off" /></label>
                <button className="primary" type="submit" disabled={boardingBusy || !boardingCode.trim()}>{boardingBusy ? "Verifying…" : "Confirm boarding"}<span>→</span></button>
                {boardingError && <div className="error-box" role="alert">{boardingError}</div>}
                {boardingResult && <p className="manifest-result" role="status"><strong>{boardingResult.alreadyBoarded ? "Already boarded" : "Boarding confirmed"}</strong> · {boardingResult.passengerName} · seats {boardingResult.seatNumbers.join(", ")} · {boardingResult.bookingReference}</p>}
              </form>
            </> : !manifestError && <div className="empty">{manifestLoading ? "Loading passenger manifest…" : "Select an assigned trip to see its passenger manifest."}</div>}
          </section>
          <section className="driver-panel driver-map-panel">
            <Suspense fallback={<p role="status">Loading Leaflet map…</p>}>
              <LiveLeafletMap
                title="Your live trip location"
                items={mapItems}
                saccoId={saccoId}
                apiBaseUrl={apiBaseUrl}
                token={sessionStorage.getItem("matatu_driver_token") ?? ""}
                emptyMessage="Your map becomes available when your assigned trip is in transit."
                tileUrl={import.meta.env.VITE_MAP_TILE_URL}
                tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
              />
            </Suspense>
          </section>
          <section className="driver-location-panel" aria-label="Location reporting information">
            <span className="location-symbol" aria-hidden="true">⌖</span>
            <div><span className="kicker">LOCATION SHARING</span><h2>{gps === "fresh" ? "Location update received" : gps === "error" ? "GPS needs attention" : "Trip location is on standby"}</h2><p>Location is reported for your assigned trip only while it is in transit. Passengers can see locations for in-transit buses in this SACCO.</p><p className="queue-status" role="status">{queueBusy ? "Uploading saved GPS points…" : queuedCount > 0 ? `${queuedCount} GPS point${queuedCount === 1 ? "" : "s"} saved on this device and waiting for network.` : "No GPS points are waiting to upload."}</p>{queueNotice && <p className="muted"><small>{queueNotice}</small></p>}</div>
          </section>
        </div>
        <aside className="driver-sidebar">
          <section className="driver-panel roster-panel">
            <div className="section-head list-head"><div><span className="kicker">ROSTER</span><h2>Assigned trips</h2></div><span className="badge">{trips.length}</span></div>
            {trips.length ? <div className="trip-list">{trips.map(trip => <button className={`trip-row ${active?.id === trip.id ? "chosen" : ""}`} key={trip.id} onClick={() => setActive(trip)}><span className="time">{new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><span><strong>{trip.status.replace("_", " ")}</strong><small>Vehicle {trip.vehicleId.slice(0, 8)}</small></span><span>›</span></button>)}</div> : <div className="empty">{loading ? "Loading trip roster…" : "Your assigned trip list will appear here."}</div>}
          </section>
          <section className="driver-panel ratings-panel">
            <div className="section-head list-head"><div><span className="kicker">PASSENGER FEEDBACK</span><h2>Your ratings</h2></div><button className="refresh" aria-label="Refresh your ratings" onClick={() => setRatingsVersion(value => value + 1)} disabled={ratingsLoading}>↻</button></div>
            {ratings ? ratings.overall.count ? <>
              <div className="rating-score"><strong>{ratings.overall.average.toFixed(2)}</strong><span className="rating-stars" aria-label={`${ratings.overall.average.toFixed(1)} out of 5 stars`}>{"★".repeat(Math.round(ratings.overall.average))}{"☆".repeat(5 - Math.round(ratings.overall.average))}</span><small>{ratings.overall.count} rating{ratings.overall.count === 1 ? "" : "s"} from passengers</small></div>
              <ul className="rating-distribution">{[...ratings.overall.distribution].reverse().map(row => { const max = Math.max(...ratings.overall.distribution.map(d => d.count), 1); return <li key={row.stars}><span className="rating-star-label">{row.stars}★</span><span className="rating-bar"><i style={{ width: `${(row.count / max) * 100}%` }} /></span><span className="rating-count">{row.count}</span></li>; })}</ul>
              <ul className="rating-list">{ratings.items.map(item => <li key={item.id}><div className="rating-item-head"><span className="rating-stars" aria-label={`${item.stars} out of 5 stars`}>{"★".repeat(item.stars)}{"☆".repeat(5 - item.stars)}</span><small>{item.routeName ?? "Trip"} · {new Date(item.createdAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}</small></div>{item.comment ? <p>{item.comment}</p> : <p className="muted">No written feedback.</p>}</li>)}</ul>
            </> : <div className="empty">Passengers can rate you once a trip is completed. You have no ratings yet.</div> : <div className="empty">{ratingsLoading ? "Loading your ratings…" : "Your passenger ratings will appear here."}</div>}
          </section>
          <p className="safety">Keep the app open during a trip. If the network drops, GPS points are saved on this device and uploaded automatically when the connection returns. Points still queued when a trip ends are discarded. Follow your SACCO’s safety procedures.</p>
          <section className="support-panel" aria-labelledby="support-title">
            <div className="support-heading"><span className="kicker">PREFERENCES & GUIDANCE</span><h2 id="support-title">Settings & help</h2></div>
            <div className="support-settings"><label htmlFor="depth-mode">Interface depth</label><select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}><option value="standard">Standard</option><option value="enhanced">Enhanced 3D depth</option></select><p>Enhanced depth adds stronger layered surfaces. Reduced-motion preferences are respected.</p></div>
            <div className="help-list">
              <details><summary>When does GPS tracking run?</summary><p>Location is shared only while your assigned trip is in transit. Your browser must permit location access and stay open. Points captured without a network connection are stored on this device and uploaded in batches once the connection returns.</p></details>
              <details><summary>What should I do if GPS needs attention?</summary><p>Check device location permission, signal, and network access. Follow SACCO procedures and do not use the phone while driving.</p></details>
              <details><summary>Who can see my location?</summary><p>Passengers signed into this SACCO’s network can see positions for buses marked in transit. Other operational views require SACCO access. Sign out on shared devices.</p></details>
            </div>
          </section>
        </aside>
      </section>
    </main>
  </div>;
}
export default App;
