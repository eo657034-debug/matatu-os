import { lazy, Suspense, useEffect, useState } from "react";
import { explainError, MatatuApiClient } from "@matatu/api-client";
import type { LiveTripMapItem } from "@matatu/maps";
import type { BookingDetail, FareQuote, PassengerTripSummary, PublicNetwork, PublicTripTrackingItem, TripProgress, TripSeatMap, UserSummary } from "@matatu/shared-types";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
function money(minor: number | null | undefined, currency = "KES") { return minor == null ? "—" : new Intl.NumberFormat("en-KE", { style: "currency", currency }).format(minor / 100); }
function firstName(name: string) { return name.trim().split(/\s+/)[0] || "there"; }
function bookingLabel(status: string) {
  if (status === "HELD") return "Seat held";
  if (status === "CONFIRMED") return "Paid";
  if (status === "CANCELLED") return "Cancelled";
  if (status === "EXPIRED") return "Hold expired";
  return status.replaceAll("_", " ").toLowerCase();
}

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [user, setUser] = useState<UserSummary | null>(null); const [networks, setNetworks] = useState<PublicNetwork[]>([]); const [trips, setTrips] = useState<PassengerTripSummary[]>([]); const [selected, setSelected] = useState<PassengerTripSummary | null>(null); const [from, setFrom] = useState(""); const [to, setTo] = useState(""); const [saccoId, setSaccoId] = useState(import.meta.env.VITE_SACCO_ID ?? ""); const [fromStage, setFromStage] = useState(""); const [toStage, setToStage] = useState(""); const [capacity, setCapacity] = useState<{ availableSeats: number; capacity: number } | null>(null); const [quote, setQuote] = useState<FareQuote | null>(null); const [booking, setBooking] = useState<{ reference: string; id: string; seatNumbers?: number[] } | null>(null); const [paymentMessage, setPaymentMessage] = useState<string | null>(null); const [phone, setPhone] = useState(""); const [password, setPassword] = useState(""); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
  const [seatMap, setSeatMap] = useState<TripSeatMap | null>(null);
  const [selectedSeat, setSelectedSeat] = useState<number | null>(null);
  const [seatVersion, setSeatVersion] = useState(0);
  const [bookings, setBookings] = useState<BookingDetail[]>([]);
  const [bookingsLoading, setBookingsLoading] = useState(false);
  const [bookingsError, setBookingsError] = useState<string | null>(null);
  const [ticketsVersion, setTicketsVersion] = useState(0);
  const [passBusyId, setPassBusyId] = useState<string | null>(null);
  const [refundConfirmId, setRefundConfirmId] = useState<string | null>(null);
  const [refundBusyId, setRefundBusyId] = useState<string | null>(null);
  const [ticketMessage, setTicketMessage] = useState<string | null>(null);
  const [draftStars, setDraftStars] = useState<Record<string, number>>({});
  const [draftComment, setDraftComment] = useState<Record<string, string>>({});
  const [rateBusyId, setRateBusyId] = useState<string | null>(null);
  const [activeTracking, setActiveTracking] = useState<PublicTripTrackingItem[]>([]);
  const [trackingNetworkId, setTrackingNetworkId] = useState("");
  const [trackingError, setTrackingError] = useState<string | null>(null);
  useEffect(() => {
    document.documentElement.dataset.depthMode = depthMode;
    localStorage.setItem("matatu-os-depth-mode", depthMode);
  }, [depthMode]);
  useEffect(() => { const token = sessionStorage.getItem("matatu_passenger_token"); if (!token) return; api.setToken(token); void api.me().then(profile => { if (profile.role !== "PASSENGER") { signOut(); setError("This screen is for passengers. Sign in with the phone number you use to book."); return; } setUser(profile); }).catch(signOut); }, []);
  useEffect(() => {
    if (!user) { setNetworks([]); return; }
    let active = true;
    api.discoveryNetworks()
      .then(list => {
        if (!active) return;
        setNetworks(list);
        setSaccoId(current => {
          if (current && list.some(network => network.id === current)) return current;
          return list.find(network => network.registration === "MATATU-LOCAL-001")?.id ?? list[0]?.id ?? "";
        });
      })
      .catch(cause => { if (active) setError(explainError(cause, "The list of SACCOs could not be loaded. Check your connection and try again.")); });
    return () => { active = false; };
  }, [user]);
  useEffect(() => {
    const networkId = saccoId.trim();
    if (!user || !networkId) { setActiveTracking([]); setTrackingNetworkId(""); return; }
    setActiveTracking([]);
    setTrackingNetworkId(networkId);
    let active = true;
    let fetching = false;
    const refresh = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const latest = await api.discoveryActiveTracking(networkId);
        if (active) { setActiveTracking(latest); setTrackingError(null); }
      } catch (cause) {
        if (active) setTrackingError(explainError(cause, "The live map could not refresh. The last positions stay on screen."));
      } finally {
        fetching = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 30_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [user, saccoId]);
  const stages = selected?.route.stages ?? [];
  const fromIndex = stages.findIndex(stage => stage.id === fromStage);
  const toIndex = stages.findIndex(stage => stage.id === toStage);
  const canQuote = Boolean(selected && fromIndex >= 0 && toIndex > fromIndex);
  const mapItems: LiveTripMapItem[] = (trackingNetworkId === saccoId.trim() ? activeTracking : []).map(item => ({
    tripId: item.tripId,
    status: item.status,
    route: item.route,
    vehicle: item.vehicle,
    location: item.location,
    isFresh: item.isFresh
  }));
  const visibleTracking = trackingNetworkId === saccoId.trim() ? activeTracking : [];
  const progressFor = (tripId: string): TripProgress | null => visibleTracking.find(item => item.tripId === tripId)?.progress ?? null;
  const selectedProgress = selected ? progressFor(selected.id) : null;
  async function login(event: React.FormEvent) { event.preventDefault(); setLoading(true); setError(null); try { const result = await api.login(phone, password); if (result.user.role !== "PASSENGER") throw new Error("This screen is for passengers. Sign in with the phone number you use to book."); api.setToken(result.accessToken); sessionStorage.setItem("matatu_passenger_token", result.accessToken); const profile = await api.me(); setUser(profile); } catch (cause) { setError(explainError(cause, "Unable to sign in. Check the phone number and password, then try again.")); } finally { setLoading(false); } }
  function signOut() { sessionStorage.removeItem("matatu_passenger_token"); api.setToken(undefined); setUser(null); setBooking(null); setPaymentMessage(null); setActiveTracking([]); setTrackingNetworkId(""); setTrackingError(null); setSeatMap(null); setSelectedSeat(null); setBookings([]); setBookingsError(null); setTicketMessage(null); setRefundConfirmId(null); setDraftStars({}); setDraftComment({}); setRateBusyId(null); }
  async function search(event?: React.FormEvent) { event?.preventDefault(); if (!saccoId) { setError("Choose a SACCO first. If the list is empty, ask the office which network you should book on."); return; } setLoading(true); setError(null); setPaymentMessage(null); try { const result = await api.discoveryTrips(saccoId, from, to); setTrips(result); setSelected(current => result.find(trip => trip.id === current?.id) ?? result[0] ?? null); setBooking(null); setCapacity(null); setQuote(null); } catch (cause) { setError(explainError(cause, "The ride search did not go through. Check your connection and try again.")); } finally { setLoading(false); } }
  function selectTrip(trip: PassengerTripSummary) { if (selected?.id !== trip.id) { setBooking(null); setCapacity(null); setQuote(null); setPaymentMessage(null); } setSelected(trip); }
  useEffect(() => {
    if (!selected) return;
    let active = true;
    setCapacity(null);
    setFromStage(selected.route.stages[0]?.id ?? "");
    setToStage(selected.route.stages.at(-1)?.id ?? "");
    void api.tripCapacity(saccoId, selected.id, { fromStageId: selected.route.stages[0]?.id, toStageId: selected.route.stages.at(-1)?.id })
      .then(result => { if (active) setCapacity({ availableSeats: result.availableSeats, capacity: result.capacity }); })
      .catch(cause => { if (active) setError(explainError(cause, "Seat availability could not be loaded. Try the ride again.")); });
    return () => { active = false; };
  }, [selected, saccoId]);
  useEffect(() => {
    if (!selected || !canQuote) { setSeatMap(null); setSelectedSeat(null); return; }
    let active = true;
    setSeatMap(null);
    void api.tripSeats(saccoId, selected.id, { fromStageId: fromStage, toStageId: toStage })
      .then(result => {
        if (!active) return;
        setSeatMap(result);
        setSelectedSeat(current => (current !== null && result.availableSeatNumbers.includes(current) ? current : null));
      })
      .catch(cause => { if (active) setError(explainError(cause, "The seat map could not be loaded. Choose the pickup and destination again.")); });
    return () => { active = false; };
  }, [selected, canQuote, fromStage, toStage, saccoId, seatVersion]);
  useEffect(() => {
    if (!user || !saccoId.trim()) { setBookings([]); setBookingsError(null); return; }
    let active = true;
    setBookingsLoading(true);
    setBookingsError(null);
    void api.myBookings(saccoId.trim())
      .then(result => { if (active) setBookings(result); })
      .catch(cause => { if (active) setBookingsError(explainError(cause, "Your tickets could not be loaded. Pull to refresh, or tap Refresh.")); })
      .finally(() => { if (active) setBookingsLoading(false); });
    return () => { active = false; };
  }, [user, saccoId, ticketsVersion]);
  useEffect(() => {
    if (!canQuote || !selected) { setQuote(null); return; }
    let active = true;
    setQuote(null);
    setError(null);
    void api.fareQuote(saccoId, selected.routeId, fromStage, toStage)
      .then(result => { if (active) setQuote(result); })
      .catch(cause => { if (active) setError(explainError(cause, "The fare could not be loaded for that journey.")); });
    return () => { active = false; };
  }, [canQuote, fromStage, toStage, selected, saccoId]);
  async function reserve() { if (!selected || !canQuote || !quote?.currentFare) { setError("Choose a pickup before the destination. The fare has to be one this SACCO has already set."); return; } setLoading(true); setError(null); setPaymentMessage(null); setTicketMessage(null); try { const result = await api.createBooking(saccoId, selected.id, { seats: 1, fromStageId: fromStage, toStageId: toStage, idempotencyKey: crypto.randomUUID() + crypto.randomUUID(), ...(selectedSeat ? { seatNumbers: [selectedSeat] } : {}) }); setBooking({ reference: result.reference, id: result.id, ...(result.seatNumbers?.length ? { seatNumbers: result.seatNumbers } : {}) }); setTicketsVersion(value => value + 1); setSeatVersion(value => value + 1); } catch (cause) { setError(explainError(cause, "The seat could not be held. Pick another seat or another ride.")); } finally { setLoading(false); } }
  async function pay() { if (!selected || !booking || !phone.trim()) { setError("Enter the M-Pesa number that should receive the prompt, like 0712 345 678."); return; } setLoading(true); setError(null); try { const result = await api.initiateMpesa(saccoId, selected.id, booking.id, phone, crypto.randomUUID() + crypto.randomUUID()); setPaymentMessage(result.status === "VERIFIED" ? "Payment received. This seat is yours. Open My tickets for the boarding code." : "Check your phone and enter your M-Pesa PIN only on the Safaricom prompt. The seat stays held until the SACCO confirms the payment. An SMS by itself is not the ticket."); setError(null); setTicketsVersion(value => value + 1); setSeatVersion(value => value + 1); } catch (cause) { setError(explainError(cause, "M-Pesa could not start. Keep the booking reference and try again, or pay the conductor in cash.")); } finally { setLoading(false); } }
  async function issuePass(item: BookingDetail) {
    setPassBusyId(item.id); setTicketMessage(null);
    try {
      await api.issueBoardingPass(saccoId, item.tripId, item.id);
      setTicketMessage("Boarding pass ready. Show the code to SACCO staff when boarding.");
      setTicketsVersion(value => value + 1);
    } catch (cause) {
      setTicketMessage(explainError(cause, "The boarding code could not be created. If the seat is paid, tap the button again."));
    } finally {
      setPassBusyId(null);
    }
  }
  async function copyPass(token: string) {
    try { await navigator.clipboard.writeText(token); setTicketMessage("Boarding code copied."); }
    catch { setTicketMessage("Copy failed. Select the code and copy it manually."); }
  }
  async function requestRefund(item: BookingDetail) {
    setRefundBusyId(item.id); setTicketMessage(null);
    try {
      const result = await api.refundBooking(saccoId, item.tripId, item.id, "Passenger requested cancellation");
      setTicketMessage(`${result.explanation} Refund ${result.refund.status.toLowerCase()} for ${money(result.refund.amountMinor, result.refund.currency)}.`);
      setRefundConfirmId(null);
      setTicketsVersion(value => value + 1);
      setSeatVersion(value => value + 1);
      setBooking(null);
      setPaymentMessage(null);
    } catch (cause) {
      setTicketMessage(explainError(cause, "The refund request did not go through. Keep the booking reference and try again."));
    } finally {
      setRefundBusyId(null);
    }
  }
  async function submitTripRating(item: BookingDetail) {
    const stars = draftStars[item.id] ?? 0;
    if (stars < 1 || stars > 5) { setTicketMessage("Choose a rating from 1 to 5 stars first."); return; }
    setRateBusyId(item.id); setTicketMessage(null);
    try {
      const comment = (draftComment[item.id] ?? "").trim();
      await api.submitRating(saccoId, { bookingId: item.id, stars, ...(comment ? { comment } : {}) });
      setTicketMessage(`Asante! You rated the ${item.trip.route.name} trip ${stars} star${stars === 1 ? "" : "s"}.`);
      setDraftStars(cur => ({ ...cur, [item.id]: 0 }));
      setDraftComment(cur => ({ ...cur, [item.id]: "" }));
      setTicketsVersion(value => value + 1);
    } catch (cause) {
      setTicketMessage(explainError(cause, "The rating was not saved. You can try again."));
      setTicketsVersion(value => value + 1);
    } finally {
      setRateBusyId(null);
    }
  }
  if (!user) return <main className="auth"><form className="login" onSubmit={login}><span className="logo">M</span><span className="kicker">MATATU OS · PASSENGER</span><h1>Your ride, with certainty.</h1><p>Search approved routes, see live capacity, and reserve your place.</p><label>Phone<input value={phone} onChange={e => setPhone(e.target.value)} required /></label><label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>{error && <b className="error">{error}</b>}<button disabled={loading}>{loading ? "Signing in…" : "Sign in"}</button></form></main>;
  return <div className="passenger-shell">
    <div className="passenger-topbar">
      <a className="passenger-brand" href="#top" aria-label="Matatu OS passenger home"><span>M</span> MATATU <strong>GO</strong></a>
      <div className="passenger-topbar-actions">
        <span className="network-badge"><span aria-hidden="true">●</span> {saccoId || "Choose a network"}</span>
        <button className="signout" onClick={signOut}>Sign out</button>
      </div>
    </div>
    <main className="app" id="top">
      <section className="passenger-hero" aria-labelledby="passenger-title">
        <span className="hero-eyebrow">YOUR JOURNEY, MADE SIMPLE</span>
        <h1 id="passenger-title">Find your matatu</h1>
        <p>Search current routes, compare live seat availability, and reserve your place.</p>
        <form className="search" id="search-form" onSubmit={search}>
          <label>From<input value={from} onChange={e => setFrom(e.target.value)} placeholder="Pickup stage" /></label><span className="arrow" aria-hidden="true">→</span>
          <label>To<input value={to} onChange={e => setTo(e.target.value)} placeholder="Destination" /></label>
          <label className="network">Network<input value={saccoId} onChange={e => setSaccoId(e.target.value)} placeholder="SACCO ID" /></label>
          <button disabled={loading}>{loading ? "Searching…" : "Find rides"}</button>
        </form>
      </section>
      <nav className="passenger-quick-actions" aria-label="Journey shortcuts">
        <a className="quick-action-card" href="#search-form"><span className="quick-action-icon" aria-hidden="true">↗</span><strong>Plan a journey</strong><small>Choose pickup and destination</small></a>
        <a className="quick-action-card" href="#available-rides"><span className="quick-action-icon" aria-hidden="true">≋</span><strong>Live rides</strong><small>See current trip availability</small></a>
        <a className="quick-action-card" href="#booking-details"><span className="quick-action-icon" aria-hidden="true">▣</span><strong>Fare & seats</strong><small>Review your selected trip</small></a>
        <a className="quick-action-card" href="#support"><span className="quick-action-icon" aria-hidden="true">?</span><strong>Booking help</strong><small>Holds, payment and confirmation</small></a>
      </nav>
      {error && <div className="error-box" role="alert">{error}</div>}
      <section className="results" aria-label="Journey search results">
        <div className="result-list" id="available-rides">
          <div className="list-head"><div><span className="kicker">AVAILABLE NOW</span><h2>{trips.length} {trips.length === 1 ? "ride" : "rides"} found</h2></div><span className="fresh"><span aria-hidden="true">●</span> Server data</span></div>
          {trips.length ? trips.map(trip => { const progress = progressFor(trip.id); return <button className={`ride ${selected?.id === trip.id ? "chosen" : ""}`} onClick={() => selectTrip(trip)} key={trip.id}><span className="ride-time">{new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><span><strong>{trip.route.name}</strong><small>{trip.vehicle.plateNumber} · {trip.vehicle.vehicleClass ? trip.vehicle.vehicleClass.replace("_", " ") : "Matatu"}{trip.vehicle.modelName ? ` (${trip.vehicle.modelName})` : ""} · {trip.driver.user.displayName}</small>{progress && <RideProgress progress={progress} />}</span><span className={`ride-state ${trip.status.toLowerCase()}`}>{trip.status === "IN_TRANSIT" ? "On route" : trip.status === "BOARDING" ? "Boarding" : "Scheduled"}</span></button>; }) : <div className="empty">Search for a pickup and destination to see approved rides.</div>}
        </div>
        <aside className="booking" id="booking-details">
          <span className="kicker">JOURNEY DETAILS</span>
          {selected ? <>
            <h2>{selected.route.origin} <span>→</span> {selected.route.destination}</h2>
            {selectedProgress && <div className="live-progress">
              <span className="kicker">LIVE TRIP</span>
              <div className="progress-track" aria-hidden="true"><i style={{ width: `${selectedProgress.progressPercent ?? 0}%` }} /></div>
              <strong>{selectedProgress.basis === "GPS" && selectedProgress.progressPercent !== null ? `${selectedProgress.progressPercent}% of the route complete` : "Live progress unavailable"}</strong>
              <small>{selectedProgress.nextStage ? `Next stop: ${selectedProgress.nextStage.name}${selectedProgress.nextStage.etaMinutes !== null ? ` · about ${selectedProgress.nextStage.etaMinutes} min` : ""}` : selectedProgress.message}</small>
              {selectedProgress.destinationEtaMinutes !== null && <small>Arrival at {selected.route.destination} in about {selectedProgress.destinationEtaMinutes} min{selectedProgress.destinationEtaAt ? ` (${new Date(selectedProgress.destinationEtaAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })})` : ""}</small>}
              {selectedProgress.basis === "GPS" && selectedProgress.speedKph === null && <small className="progress-note">{selectedProgress.message}</small>}
              <small className={`schedule-note ${selectedProgress.scheduleStatus.toLowerCase()}`}>Schedule: {selectedProgress.scheduleStatus.replace("_", " ")}{selectedProgress.startDelayMinutes !== null && selectedProgress.startDelayMinutes > 0 ? ` · started ${selectedProgress.startDelayMinutes} min late` : ""}</small>
            </div>}
            <div className="availability"><strong>{capacity?.availableSeats ?? "—"}</strong><span>available seats<br /><small>of {capacity?.capacity ?? "—"}</small></span></div>
            <label>Pickup stage<select value={fromStage} onChange={e => setFromStage(e.target.value)}>{stages.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label>
            <label>Destination<select value={toStage} onChange={e => setToStage(e.target.value)}>{stages.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label>
            <div className="seat-picker">
              <div className="seat-head"><span className="kicker">SELECT YOUR SEAT</span><small>{seatMap ? `${seatMap.availableSeats} of ${seatMap.capacity} free` : "Loading seat map…"}</small></div>
              {seatMap ? <>
                <div className="seat-grid" role="group" aria-label="Available seats">
                  {seatMap.seats.map(seat => <button key={seat.seatNumber} type="button" className={`seat ${seat.status === "OCCUPIED" ? "occupied" : ""} ${selectedSeat === seat.seatNumber ? "selected" : ""}`} disabled={seat.status === "OCCUPIED"} aria-pressed={selectedSeat === seat.seatNumber} aria-label={`Seat ${seat.seatNumber}${seat.status === "OCCUPIED" ? " occupied" : " available"}`} onClick={() => setSelectedSeat(current => current === seat.seatNumber ? null : seat.seatNumber)}><span aria-hidden="true">{seat.seatNumber}</span></button>)}
                </div>
                <small className="seat-note">{selectedSeat ? `Seat ${selectedSeat} selected · tap again to clear` : "Tap a seat, or leave this unselected for the next available seat."}{seatMap.unassignedSeats > 0 ? ` ${seatMap.unassignedSeats} seat${seatMap.unassignedSeats === 1 ? " was" : "s were"} sold without a specific assignment.` : ""}</small>
              </> : <small className="seat-note">Choose a valid pickup and destination to load the seat map.</small>}
            </div>
            <div className="fare"><span>Current fare</span><strong>{money(quote?.currentFare?.amountMinor, quote?.currentFare?.currency)}</strong><small>Today’s estimate: {money(quote?.dailyEstimate.minimumMinor, quote?.dailyEstimate.currency)} – {money(quote?.dailyEstimate.maximumMinor, quote?.dailyEstimate.currency)}</small></div>
            {booking ? <div className="ticket"><span>HOLD CREATED</span><strong>{booking.reference}</strong>{booking.seatNumbers?.length ? <small>Seat{booking.seatNumbers.length > 1 ? "s" : ""} {booking.seatNumbers.join(", ")}</small> : null}<label>M-Pesa phone<input value={phone} onChange={e => setPhone(e.target.value)} placeholder="+254 7xx xxx xxx" /></label><button onClick={() => void pay()} disabled={loading}>Pay with M-Pesa</button>{paymentMessage && <small className="success">{paymentMessage}</small>}<small>Payment confirmation will follow the verified provider callback.</small></div> : <button className="reserve" onClick={() => void reserve()} disabled={loading || !quote?.currentFare || !capacity?.availableSeats}>{selectedSeat ? `Reserve seat ${selectedSeat}` : "Reserve one seat"}</button>}
          </> : <div className="empty">Choose a ride to see seats, fare and booking options.</div>}
        </aside>
      </section>
      <section className="passenger-tickets" aria-labelledby="tickets-title">
        <div className="list-head">
          <div><span className="kicker">MY TICKETS</span><h2 id="tickets-title">{bookings.length ? `${bookings.length} booking${bookings.length === 1 ? "" : "s"}` : "No bookings yet"}</h2></div>
          <button type="button" className="refresh-tickets" onClick={() => setTicketsVersion(value => value + 1)} disabled={bookingsLoading}>{bookingsLoading ? "Refreshing…" : "Refresh"}</button>
        </div>
        {ticketMessage && <p className="ticket-message" role="status">{ticketMessage}</p>}
        {bookingsError && <div className="error-box" role="alert">{bookingsError}</div>}
        {bookings.length ? <div className="ticket-list">{bookings.map(item => {
          const seatNumbers = item.seatAssignments.map(seat => seat.seatNumber);
          const openRefund = item.refunds.find(refund => ["REQUESTED", "APPROVED"].includes(refund.status));
          const pass = item.boardingPass;
          const canRefund = item.status === "CONFIRMED" && !openRefund && item.seatAssignments.every(assignment => assignment.boardedAt === null);
          return <article className="ticket-card" key={item.id}>
            <div className="ticket-card-head">
              <div><span className="kicker">{item.trip.route.name}</span><h3>{item.reference}</h3></div>
              <span className={`ride-state ${item.status.toLowerCase()}`}>{item.status}</span>
            </div>
            <p>{new Date(item.trip.scheduledAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })} · {item.trip.vehicle.plateNumber}</p>
            <p>{seatNumbers.length ? `Seat${seatNumbers.length === 1 ? "" : "s"} ${seatNumbers.join(", ")}` : `${item.seats} seat${item.seats === 1 ? "" : "s"}`} · {money(item.fareAmountMinor, item.currency)}</p>
            {openRefund && <p className="ticket-note">Refund {openRefund.status.toLowerCase()} · {money(openRefund.amountMinor, openRefund.currency)}</p>}
            {pass ? <div className="boarding-code">
              <span>{pass.status === "USED" ? "BOARDING PASS USED" : pass.status === "REVOKED" ? "BOARDING PASS REVOKED" : "BOARDING PASS"}</span>
              <code>{pass.token}</code>
              {pass.status === "ACTIVE" && <div className="ticket-actions"><button type="button" onClick={() => void copyPass(pass.token)}>Copy code</button></div>}
            </div> : item.status === "CONFIRMED" ? <div className="ticket-actions"><button type="button" onClick={() => void issuePass(item)} disabled={passBusyId === item.id}>{passBusyId === item.id ? "Issuing…" : "Get boarding pass"}</button></div> : null}
            {canRefund && (refundConfirmId === item.id
              ? <div className="refund-confirm"><small>This cancels the booking and starts a refund request.</small><div className="ticket-actions"><button type="button" onClick={() => void requestRefund(item)} disabled={refundBusyId === item.id}>{refundBusyId === item.id ? "Requesting…" : "Confirm refund"}</button><button type="button" className="plain" onClick={() => setRefundConfirmId(null)} disabled={refundBusyId === item.id}>Keep booking</button></div></div>
              : <div className="ticket-actions"><button type="button" className="plain" onClick={() => setRefundConfirmId(item.id)}>Request refund</button></div>)}
            {item.status === "CONFIRMED" && item.trip.status === "COMPLETED" && (item.rating
              ? <div className="trip-rating rated"><span className="kicker">YOUR RATING</span><div className="rating-stars" aria-label={`You rated ${item.rating.stars} out of 5 stars`}>{"★".repeat(item.rating.stars)}{"☆".repeat(5 - item.rating.stars)}</div><small>Shared with the driver on {new Date(item.rating.createdAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}.</small></div>
              : <div className="trip-rating">
                  <span className="kicker">RATE YOUR DRIVER</span>
                  <div className="star-input" role="radiogroup" aria-label="Choose a star rating">
                    {[1, 2, 3, 4, 5].map(n => <button key={n} type="button" role="radio" aria-checked={(draftStars[item.id] ?? 0) === n} aria-label={`${n} star${n === 1 ? "" : "s"}`} className={(draftStars[item.id] ?? 0) >= n ? "on" : ""} disabled={rateBusyId === item.id} onClick={() => setDraftStars(cur => ({ ...cur, [item.id]: n }))}>★</button>)}
                  </div>
                  <textarea className="rating-comment" rows={2} maxLength={500} placeholder="Optional: tell the SACCO how the trip went." value={draftComment[item.id] ?? ""} onChange={e => setDraftComment(cur => ({ ...cur, [item.id]: e.target.value }))} />
                  <div className="ticket-actions"><button type="button" onClick={() => void submitTripRating(item)} disabled={rateBusyId === item.id || !(draftStars[item.id] ?? 0)}>{rateBusyId === item.id ? "Submitting…" : "Submit rating"}</button></div>
                </div>
            )}
          </article>;
        })}</div> : <div className="empty">Bookings for this network appear here after you reserve a seat.</div>}
      </section>
      {saccoId.trim() && <section className="passenger-map-panel">
        <Suspense fallback={<p role="status">Loading Leaflet map…</p>}>
          <LiveLeafletMap
            title="Buses in transit"
            items={mapItems}
            saccoId={saccoId.trim()}
            apiBaseUrl={apiBaseUrl}
            token={sessionStorage.getItem("matatu_passenger_token") ?? ""}
            emptyMessage="No buses are currently reporting an in-transit location for this network."
            tileUrl={import.meta.env.VITE_MAP_TILE_URL}
            tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
          />
        </Suspense>
        {trackingError && <p className="error-box" role="alert">Live tracking refresh failed: {trackingError}. Previously loaded positions remain marked by freshness.</p>}
      </section>}
      <p className="disclaimer">Availability is based on trip state, capacity and current data freshness—not GPS coordinates alone.</p>
      <section className="support-panel" id="support" aria-labelledby="support-title">
        <div className="support-heading"><span className="kicker">PREFERENCES & GUIDANCE</span><h2 id="support-title">Settings & help</h2></div>
        <div className="support-settings"><label htmlFor="depth-mode">Interface depth</label><select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}><option value="standard">Standard</option><option value="enhanced">Enhanced 3D depth</option></select><p>Enhanced depth adds stronger layered surfaces. Reduced-motion preferences are respected.</p></div>
        <div className="help-list">
          <details><summary>How do I book a seat?</summary><p>Search for your pickup and destination, choose an available trip, review the fare, then reserve a seat. Your seat is held for up to 10 minutes while you pay; a hold is not yet a travel ticket.</p></details>
          <details><summary>When is my booking confirmed?</summary><p>Wait until this app confirms your booking. An M-Pesa prompt or payment SMS by itself is not a confirmed ticket. Keep the booking reference shown on screen.</p></details>
          <details><summary>M-Pesa says I paid, but my booking is still pending. What should I do?</summary><p>Do not pay again while the first payment is being checked. Keep your booking reference and M-Pesa receipt, then ask SACCO booking staff to check the payment. Never share your M-Pesa PIN or one-time code.</p></details>
          <details><summary>How can I speak to someone?</summary><p>For help with a fare, seat, or payment, contact the SACCO through its official customer-service channel or visit its booking counter. This app does not currently offer live chat. Share your booking reference, but never your PIN or one-time code.</p></details>
          <details><summary>What if seats or fares change?</summary><p>Capacity and fares are checked against current server data. If a request is declined, search again and choose another available trip.</p></details>
          <details><summary>Can I see buses on a map?</summary><p>The map shows driver-reported GPS for in-transit buses in the selected SACCO. Updates arrive live when connected; positions older than 90 seconds are marked stale. ETAs are estimated only when recent GPS and route stage coordinates are available — a stale or missing position is not an ETA.</p></details>
        </div>
      </section>
    </main>
  </div>;
}
function RideProgress({ progress }: { progress: TripProgress }) {
  if (progress.basis !== "GPS") return <small className="ride-eta">{progress.message}</small>;
  const parts = [
    progress.progressPercent !== null ? `${progress.progressPercent}% along route` : null,
    progress.nextStage ? `next stop ${progress.nextStage.name}` : null,
    progress.destinationEtaMinutes !== null ? `arrival ~${progress.destinationEtaMinutes} min` : "ETA unavailable"
  ].filter(Boolean);
  return <small className="ride-eta">{parts.join(" · ")}</small>;
}
export default App;
