import { lazy, Suspense, useEffect, useState } from "react";
import { explainError, MatatuApiClient, endSession, resumeSession, sessionToken, startSession } from "@matatu/api-client";
import { Icon, InstallApp } from "@matatu/ui";
import type { LiveTripMapItem } from "@matatu/maps";
import type { BookingDetail, FareQuote, PassengerTripSummary, PublicNetwork, PublicTripTrackingItem, TripProgress, TripSeatMap, UserSummary } from "@matatu/shared-types";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const SESSION_KEY = "matatu_passenger_session";

function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (value: number) => (value * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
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

async function passengerSignupRequest<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${apiBaseUrl}/api/v1/auth/passenger/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const payload = await response.json().catch(() => null) as { data?: T; error?: { message?: string } } | null;
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? `Sign-up request failed (${response.status}).`);
  }
  if (!payload?.data) throw new Error("The server returned an invalid sign-up response.");
  return payload.data;
}

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [user, setUser] = useState<UserSummary | null>(null); const [networks, setNetworks] = useState<PublicNetwork[]>([]); const [trips, setTrips] = useState<PassengerTripSummary[]>([]); const [selected, setSelected] = useState<PassengerTripSummary | null>(null); const [from, setFrom] = useState(""); const [to, setTo] = useState(""); const [saccoId, setSaccoId] = useState(import.meta.env.VITE_SACCO_ID ?? ""); const [fromStage, setFromStage] = useState(""); const [toStage, setToStage] = useState(""); const [capacity, setCapacity] = useState<{ availableSeats: number; capacity: number } | null>(null); const [quote, setQuote] = useState<FareQuote | null>(null); const [booking, setBooking] = useState<{ reference: string; id: string; seatNumbers?: number[] } | null>(null); const [paymentMessage, setPaymentMessage] = useState<string | null>(null); const [phone, setPhone] = useState(""); const [password, setPassword] = useState(""); const [showPassword, setShowPassword] = useState(false); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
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
  const [nearMeBusy, setNearMeBusy] = useState(false);
  const [nearMeNotice, setNearMeNotice] = useState<string | null>(null);
  const [focusedTripId, setFocusedTripId] = useState<string | null>(null);
  const [privacyMessage, setPrivacyMessage] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [eraseOpen, setEraseOpen] = useState(false);
  const [erasePassword, setErasePassword] = useState("");
  const [eraseConfirmation, setEraseConfirmation] = useState("");
  const [eraseBusy, setEraseBusy] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [signupOpen, setSignupOpen] = useState(false);
  const [signupPhone, setSignupPhone] = useState("");
  const [signupName, setSignupName] = useState("");
  const [signupPassword, setSignupPassword] = useState("");
  const [signupCode, setSignupCode] = useState("");
  const [signupChallenge, setSignupChallenge] = useState<string | null>(null);
  const [signupBusy, setSignupBusy] = useState(false);
  const [signupError, setSignupError] = useState<string | null>(null);
  const [signupNotice, setSignupNotice] = useState<string | null>(null);
  useEffect(() => {
    document.documentElement.dataset.depthMode = depthMode;
    localStorage.setItem("matatu-os-depth-mode", depthMode);
  }, [depthMode]);
  useEffect(() => { if (!resumeSession(api, SESSION_KEY)) return; void api.me().then(profile => { if (profile.role !== "PASSENGER") { signOut(); setError("This screen is for passengers. Sign in with the phone number you use to book."); return; } setUser(profile); }).catch(signOut); }, []);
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
  useEffect(() => {
    if (!focusedTripId || !activeTracking.length) return;
    if (!activeTracking.some(item => item.tripId === focusedTripId)) setFocusedTripId(null);
  }, [activeTracking, focusedTripId]);
  const stages = selected?.route.stages ?? [];
  const fromIndex = stages.findIndex(stage => stage.id === fromStage);
  const toIndex = stages.findIndex(stage => stage.id === toStage);
  const canQuote = Boolean(selected && fromIndex >= 0 && toIndex > fromIndex);
  const mapItems: LiveTripMapItem[] = (trackingNetworkId === saccoId.trim() ? activeTracking : []).filter(item => !focusedTripId || item.tripId === focusedTripId).map(item => ({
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
  async function login(event: React.FormEvent) { event.preventDefault(); setLoading(true); setError(null); setAccountNotice(null); try { const result = await api.login(phone, password); if (result.user.role !== "PASSENGER") throw new Error("This screen is for passengers. Sign in with the phone number you use to book."); startSession(api, SESSION_KEY, result); const profile = await api.me(); setUser(profile); } catch (cause) { endSession(api, SESSION_KEY); setUser(null); setError(explainError(cause, "Unable to sign in. Check the phone number and password, then try again.")); } finally { setLoading(false); } }
  async function requestSignupCode(event?: React.FormEvent) {
    event?.preventDefault();
    setSignupBusy(true);
    setSignupError(null);
    setSignupNotice(null);
    try {
      const result = await passengerSignupRequest<{ challengeToken: string; expiresAt: string }>("register/code", { phone: signupPhone });
      setSignupChallenge(result.challengeToken);
      setSignupNotice("A 6-digit verification code was sent to your phone. It expires in 10 minutes.");
    } catch (cause) {
      setSignupError(explainError(cause, "We could not send a verification code. Check your connection and try again."));
    } finally {
      setSignupBusy(false);
    }
  }
  async function completeSignup(event: React.FormEvent) {
    event.preventDefault();
    if (!signupChallenge) return;
    setSignupBusy(true);
    setSignupError(null);
    try {
      const result = await passengerSignupRequest<Awaited<ReturnType<MatatuApiClient["login"]>>>("register", {
        phone: signupPhone,
        challengeToken: signupChallenge,
        code: signupCode,
        displayName: signupName,
        password: signupPassword
      });
      if (result.user.role !== "PASSENGER") throw new Error("Passenger registration returned an unexpected account type.");
      startSession(api, SESSION_KEY, result);
      setUser(result.user);
      setSignupOpen(false);
      setSignupChallenge(null);
      setSignupPassword("");
      setSignupCode("");
    } catch (cause) {
      endSession(api, SESSION_KEY);
      setUser(null);
      setSignupError(explainError(cause, "We could not create your account. Check the code and try again."));
    } finally {
      setSignupBusy(false);
    }
  }
  function closeSignup() {
    setSignupOpen(false);
    setSignupChallenge(null);
    setSignupCode("");
    setSignupPassword("");
    setSignupError(null);
    setSignupNotice(null);
  }
  function signOut() { endSession(api, SESSION_KEY); setUser(null); setBooking(null); setPaymentMessage(null); setActiveTracking([]); setTrackingNetworkId(""); setTrackingError(null); setSeatMap(null); setSelectedSeat(null); setBookings([]); setBookingsError(null); setTicketMessage(null); setRefundConfirmId(null); setDraftStars({}); setDraftComment({}); setRateBusyId(null); setPrivacyMessage(null); setEraseOpen(false); setErasePassword(""); setEraseConfirmation(""); setExportBusy(false); setEraseBusy(false); }
  async function useNearestStage() {
    if (!selected) return;
    const located = selected.route.stages.filter(stage => stage.latitude !== null && stage.longitude !== null);
    if (!located.length) { setNearMeNotice("This route has no mapped stages yet. Choose your pickup from the list."); return; }
    if (typeof navigator === "undefined" || !navigator.geolocation) { setNearMeNotice("This browser cannot read your location. Choose your pickup from the list."); return; }
    setNearMeBusy(true);
    setNearMeNotice(null);
    navigator.geolocation.getCurrentPosition(
      position => {
        const nearest = located
          .map(stage => ({ stage, km: distanceKm(position.coords.latitude, position.coords.longitude, stage.latitude as number, stage.longitude as number) }))
          .sort((left, right) => left.km - right.km)[0];
        setNearMeBusy(false);
        if (!nearest) { setNearMeNotice("No mapped stage was found near you."); return; }
        setFromStage(nearest.stage.id);
        if (toStage === nearest.stage.id) setToStage("");
        setNearMeNotice(`${nearest.stage.name} is about ${nearest.km < 1 ? `${Math.round(nearest.km * 1000)} m` : `${nearest.km.toFixed(1)} km`} from you. Your bus will stop there.`);
      },
      () => {
        setNearMeBusy(false);
        setNearMeNotice("Location permission was declined. Choose your pickup from the list, or allow location and try again.");
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 }
    );
  }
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
  async function downloadMyData() {
    setExportBusy(true); setPrivacyMessage(null);
    try {
      const data = await api.exportMyData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `matatu-data-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      const parts = [
        `${data.bookings.length} booking${data.bookings.length === 1 ? "" : "s"}`,
        `${data.ratings.length} rating${data.ratings.length === 1 ? "" : "s"}`,
        `${data.incidents.length} report${data.incidents.length === 1 ? "" : "s"}`
      ];
      setPrivacyMessage(`Download started with ${parts.join(", ")}. The file stays on this device.`);
    } catch (cause) {
      setPrivacyMessage(explainError(cause, "Your data could not be prepared. Check your connection and try again."));
    } finally {
      setExportBusy(false);
    }
  }
  async function deleteMyAccount() {
    if (eraseConfirmation.trim() !== "DELETE") { setPrivacyMessage("Type DELETE in capitals to confirm account deletion."); return; }
    if (!erasePassword) { setPrivacyMessage("Enter your account password to delete the account."); return; }
    setEraseBusy(true); setPrivacyMessage(null);
    try {
      const result = await api.eraseMyAccount({ password: erasePassword, confirmation: "DELETE" });
      setEraseOpen(false); setErasePassword(""); setEraseConfirmation("");
      setAccountNotice(result.message);
      signOut();
    } catch (cause) {
      setPrivacyMessage(explainError(cause, "The account could not be deleted. Check your password and any active booking, then try again."));
    } finally {
      setEraseBusy(false);
    }
  }
  if (!user) return <main className="auth">
    {signupOpen ? (
      <form className="login" onSubmit={signupChallenge ? completeSignup : requestSignupCode}>
        <span className="logo">M</span>
        <span className="kicker">PASSENGER ACCOUNT</span>
        <h1>{signupChallenge ? "Verify your phone" : "Create your account"}</h1>
        <p>{signupChallenge ? "Enter the code we sent, then choose your account name and password." : "Use your mobile number to keep bookings and tickets together."}</p>
        <label><span className="field-label"><Icon name="phone" size={15} /> PHONE</span><input type="tel" value={signupPhone} onChange={event => setSignupPhone(event.target.value)} inputMode="tel" autoComplete="tel" placeholder="07xx xxx xxx" disabled={Boolean(signupChallenge)} required /></label>
        {signupChallenge && <>
          <label><span className="field-label"><Icon name="key" size={15} /> VERIFICATION CODE</span><input value={signupCode} onChange={event => setSignupCode(event.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="6-digit code" required /></label>
          <label><span className="field-label"><Icon name="person" size={15} /> YOUR NAME</span><input value={signupName} onChange={event => setSignupName(event.target.value)} autoComplete="name" minLength={2} maxLength={80} required /></label>
          <label><span className="field-label"><Icon name="lock" size={15} /> CREATE PASSWORD</span><input type="password" value={signupPassword} onChange={event => setSignupPassword(event.target.value)} autoComplete="new-password" minLength={8} maxLength={128} required /></label>
        </>}
        {signupNotice && <p className="account-notice" role="status">{signupNotice}</p>}
        {signupError && <b className="error" role="alert">{signupError}</b>}
        <button disabled={signupBusy}>{signupBusy ? "PLEASE WAIT…" : signupChallenge ? "VERIFY & CREATE ACCOUNT" : "SEND VERIFICATION CODE"}</button>
        {signupChallenge && <button type="button" className="signup-link" onClick={() => void requestSignupCode()} disabled={signupBusy}>Send a new code</button>}
        <button type="button" className="signup-link" onClick={closeSignup}>Back to sign in</button>
      </form>
    ) : (
      <form className="login" onSubmit={login}>
        <span className="logo">M</span>
        <span className="kicker">PASSENGER</span>
        <h1>Sign in</h1>
        <p>Book a seat and keep your ticket here.</p>
        <label><span className="field-label"><Icon name="phone" size={15} /> PHONE</span><input type="tel" value={phone} onChange={event => setPhone(event.target.value)} inputMode="tel" autoComplete="username" placeholder="07xx xxx xxx" required /></label>
        <label><span className="field-label"><Icon name="lock" size={15} /> PASSWORD</span><div className="password-row"><input type={showPassword ? "text" : "password"} value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required /><button type="button" className="peek" aria-label={showPassword ? "Hide password" : "Show password"} onClick={() => setShowPassword(value => !value)}><Icon name={showPassword ? "eyeOff" : "eye"} size={18} /></button></div></label>
        {error && <b className="error" role="alert">{error}</b>}
        {accountNotice && <p className="account-notice" role="status">{accountNotice}</p>}
        <button disabled={loading}>{loading ? "WAIT…" : <><Icon name="arrowRight" size={18} /> SIGN IN</>}</button>
        <button type="button" className="signup-link" onClick={() => { setSignupOpen(true); setSignupPhone(phone); setSignupError(null); setSignupNotice(null); }}>New to Matatu GO? Create an account</button>
      </form>
    )}
    <InstallApp appName="Matatu GO" compact className="auth-install" />
  </main>;
  return <div className="passenger-shell">
    <div className="passenger-topbar">
      <a className="passenger-brand" href="#top" aria-label="Matatu OS passenger home"><span>M</span> MATATU <strong>GO</strong></a>
      <div className="passenger-topbar-actions">
        <span className="network-badge"><span aria-hidden="true">●</span> {networks.find(network => network.id === saccoId)?.name ?? "Choose a network"}</span>
        <button className="signout" onClick={signOut} aria-label="Sign out"><Icon name="exit" size={16} /> <span>Sign out</span></button>
      </div>
    </div>
    <main className="app" id="top">
      <section className="passenger-hero" aria-labelledby="passenger-title">
        <span className="hero-eyebrow">MATATU · WHERE TO?</span>
        <h1 id="passenger-title">Where are you going?</h1>
        <p>Pick your stage. See the bus. Save a seat.</p>
        <form className="search" id="search-form" onSubmit={search}>
          <label><span className="field-label"><Icon name="pin" size={15} /> FROM</span><input value={from} onChange={e => setFrom(e.target.value)} placeholder="Pickup stage" /></label><span className="arrow" aria-hidden="true">→</span>
          <label><span className="field-label"><Icon name="flag" size={15} /> TO</span><input value={to} onChange={e => setTo(e.target.value)} placeholder="Destination" /></label>
          <label className="network"><span className="field-label"><Icon name="building" size={15} /> SACCO</span><select value={saccoId} onChange={e => setSaccoId(e.target.value)}>{networks.length ? networks.map(network => <option key={network.id} value={network.id}>{network.name}</option>) : <option value="">No networks yet</option>}</select></label>
          <button disabled={loading || !saccoId}>{loading ? "SEARCHING…" : <><Icon name="search" size={18} /> FIND A SEAT</>}</button>
        </form>
      </section>
      <nav className="passenger-quick-actions" aria-label="Journey shortcuts">
        <a className="quick-action-card" href="#search-form"><span className="quick-action-icon" aria-hidden="true"><Icon name="search" size={24} /></span><strong>Find a seat</strong><small>Pick up here, drop there</small></a>
        <a className="quick-action-card" href="#available-rides"><span className="quick-action-icon" aria-hidden="true"><Icon name="bus" size={24} /></span><strong>Buses now</strong><small>See buses on the road</small></a>
        <a className="quick-action-card" href="#booking-details"><span className="quick-action-icon" aria-hidden="true"><Icon name="ticket" size={24} /></span><strong>Seat & fare</strong><small>Choose a seat and pay</small></a>
        <a className="quick-action-card" href="#support"><span className="quick-action-icon" aria-hidden="true"><Icon name="help" size={24} /></span><strong>Help</strong><small>Booking questions</small></a>
      </nav>
      {error && <div className="error-box" role="alert">{error}</div>}
      <section className="results" aria-label="Journey search results">
        <div className="result-list" id="available-rides">
          <div className="list-head"><div><span className="kicker"><Icon name="bus" size={15} /> RIDES</span><h2>{trips.length ? `${trips.length} ride${trips.length === 1 ? "" : "s"} today` : "No rides yet"}</h2></div><span className="fresh"><span aria-hidden="true">●</span> Updated now</span></div>
          {trips.length ? trips.map(trip => { const progress = progressFor(trip.id); return <button className={`ride ${selected?.id === trip.id ? "chosen" : ""}`} onClick={() => selectTrip(trip)} key={trip.id}><span className="ride-time">{new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><span><strong>{trip.route.name}</strong><small>{trip.vehicle.plateNumber} · {trip.vehicle.vehicleClass ? trip.vehicle.vehicleClass.replace("_", " ") : "Matatu"}{trip.vehicle.modelName ? ` (${trip.vehicle.modelName})` : ""} · {trip.driver.user.displayName}</small>{progress && <RideProgress progress={progress} />}</span><span className={`ride-state ${trip.status.toLowerCase()}`}>{trip.status === "IN_TRANSIT" ? "On route" : trip.status === "BOARDING" ? "Boarding" : "Scheduled"}</span></button>; }) : <div className="empty">Search for a pickup and destination to see approved rides.</div>}
        </div>
        <aside className="booking" id="booking-details">
          <span className="kicker"><Icon name="ticket" size={15} /> YOUR RIDE</span>
          {selected ? <>
            <h2>{selected.route.origin} <span>→</span> {selected.route.destination}</h2>
            {selectedProgress && <div className="live-progress">
              <span className="kicker"><Icon name="pin" size={15} /> ON THE ROAD</span>
              <div className="progress-track" aria-hidden="true"><i style={{ width: `${selectedProgress.progressPercent ?? 0}%` }} /></div>
              <strong>{selectedProgress.basis === "GPS" && selectedProgress.progressPercent !== null ? `${selectedProgress.progressPercent}% of the way there` : "Live position not available"}</strong>
              <small>{selectedProgress.nextStage ? `Next stop: ${selectedProgress.nextStage.name}${selectedProgress.nextStage.etaMinutes !== null ? ` · about ${selectedProgress.nextStage.etaMinutes} min` : ""}` : selectedProgress.message}</small>
              {selectedProgress.destinationEtaMinutes !== null && <small>Arrival at {selected.route.destination} in about {selectedProgress.destinationEtaMinutes} min{selectedProgress.destinationEtaAt ? ` (${new Date(selectedProgress.destinationEtaAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })})` : ""}</small>}
              {selectedProgress.basis === "GPS" && selectedProgress.speedKph === null && <small className="progress-note">{selectedProgress.message}</small>}
              <small className={`schedule-note ${selectedProgress.scheduleStatus.toLowerCase()}`}>{selectedProgress.scheduleStatus === "ON_TIME" ? "Running on time" : selectedProgress.scheduleStatus === "LATE" ? "Running late" : selectedProgress.scheduleStatus === "EARLY" ? "Ahead of time" : "Not started yet"}{selectedProgress.startDelayMinutes !== null && selectedProgress.startDelayMinutes > 0 ? ` · left ${selectedProgress.startDelayMinutes} min late` : ""}</small>
            </div>}
            <div className="availability"><strong>{capacity?.availableSeats ?? "—"}</strong><span>seats free<br /><small>of {capacity?.capacity ?? "—"}</small></span></div>
            <label><span className="field-label"><Icon name="pin" size={15} /> PICK UP</span><select value={fromStage} onChange={e => setFromStage(e.target.value)}>{stages.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label>
            <div className="near-me">
              <button type="button" onClick={() => void useNearestStage()} disabled={nearMeBusy}><Icon name="pin" size={16} /> {nearMeBusy ? "Finding you…" : "Use my location"}</button>
              {nearMeNotice && <small role="status">{nearMeNotice}</small>}
            </div>
            <label><span className="field-label"><Icon name="flag" size={15} /> DROP</span><select value={toStage} onChange={e => setToStage(e.target.value)}>{stages.map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label>
            <div className="seat-picker">
              <div className="seat-head"><span className="kicker"><Icon name="grid" size={15} /> PICK A SEAT</span><small>{seatMap ? `${seatMap.availableSeats} seats free` : "Loading seats…"}</small></div>
              {seatMap ? <>
                <div className="seat-grid" role="group" aria-label="Available seats">
                  {seatMap.seats.map(seat => <button key={seat.seatNumber} type="button" className={`seat ${seat.status === "OCCUPIED" ? "occupied" : ""} ${selectedSeat === seat.seatNumber ? "selected" : ""}`} disabled={seat.status === "OCCUPIED"} aria-pressed={selectedSeat === seat.seatNumber} aria-label={`Seat ${seat.seatNumber}${seat.status === "OCCUPIED" ? " occupied" : " available"}`} onClick={() => setSelectedSeat(current => current === seat.seatNumber ? null : seat.seatNumber)}><span aria-hidden="true">{seat.seatNumber}</span></button>)}
                </div>
                <small className="seat-note">{selectedSeat ? `Seat ${selectedSeat} selected · tap again to clear` : "Tap a seat, or leave this unselected for the next available seat."}{seatMap.unassignedSeats > 0 ? ` ${seatMap.unassignedSeats} seat${seatMap.unassignedSeats === 1 ? " was" : "s were"} sold without a specific assignment.` : ""}</small>
              </> : <small className="seat-note">Choose a valid pickup and destination to load the seat map.</small>}
            </div>
            <div className="fare"><span>FARE</span><strong>{money(quote?.currentFare?.amountMinor, quote?.currentFare?.currency)}</strong><small>Today’s range: {money(quote?.dailyEstimate.minimumMinor, quote?.dailyEstimate.currency)} – {money(quote?.dailyEstimate.maximumMinor, quote?.dailyEstimate.currency)}</small></div>
            {booking ? <div className="ticket"><span>SEAT HELD</span><strong>{booking.reference}</strong>{booking.seatNumbers?.length ? <small>Seat{booking.seatNumbers.length > 1 ? "s" : ""} {booking.seatNumbers.join(", ")}</small> : null}<label><span className="field-label"><Icon name="phone" size={15} /> M-PESA NUMBER</span><input value={phone} onChange={e => setPhone(e.target.value)} inputMode="tel" placeholder="07xx xxx xxx" /></label><button onClick={() => void pay()} disabled={loading}>{loading ? "WAIT…" : <><Icon name="wallet" size={18} /> PAY NOW</>}</button>{paymentMessage && <small className="success">{paymentMessage}</small>}<small>Status changes to Paid when the SACCO confirms your money.</small></div> : <button className="reserve" onClick={() => void reserve()} disabled={loading || !quote?.currentFare || !capacity?.availableSeats}>{loading ? "HOLDING…" : <><Icon name="ticket" size={19} /> {selectedSeat ? `HOLD SEAT ${selectedSeat}` : "HOLD MY SEAT"}</>}</button>}
          </> : <div className="empty">Choose a ride to see seats, fare and booking options.</div>}
        </aside>
      </section>
      <section className="passenger-tickets" aria-labelledby="tickets-title">
        <div className="list-head">
          <div><span className="kicker"><Icon name="ticket" size={15} /> MY TICKETS</span><h2 id="tickets-title">{bookings.length ? `${bookings.length} ticket${bookings.length === 1 ? "" : "s"}` : "No tickets yet"}</h2></div>
          <button type="button" className="refresh-tickets" onClick={() => setTicketsVersion(value => value + 1)} disabled={bookingsLoading}>{bookingsLoading ? "Checking…" : <><Icon name="refresh" size={16} /> Check again</>}</button>
        </div>
        {ticketMessage && <p className="ticket-message" role="status">{ticketMessage}</p>}
        {bookingsError && <div className="error-box" role="alert">{bookingsError}</div>}
        {bookings.length ? <div className="ticket-list">{bookings.map(item => {
          const seatNumbers = item.seatAssignments.map(seat => seat.seatNumber);
          const openRefund = item.refunds.find(refund => ["REQUESTED", "APPROVED"].includes(refund.status));
          const pass = item.boardingPass;
          const canRefund = item.status === "CONFIRMED" && !openRefund && item.seatAssignments.every(assignment => assignment.boardedAt === null);
          const bus = visibleTracking.find(tracked => tracked.tripId === item.trip.id);
          const pickupEta = bus?.progress.upcomingStages.find(stage => stage.id === item.fromStageId) ?? (bus?.progress.nextStage?.id === item.fromStageId ? bus.progress.nextStage : null);
          const pickupStage = bus && item.fromStageId ? item.trip.route.stages.find(stage => stage.id === item.fromStageId) ?? null : null;
          const pickupPassed = Boolean(bus?.progress.nextStage && pickupStage && pickupStage.sequence < bus.progress.nextStage.sequence);
          return <article className="ticket-card" key={item.id}>
            <div className="ticket-card-head">
              <div><span className="kicker">{item.trip.route.name}</span><h3>{item.reference}</h3></div>
              <span className={`ride-state ${item.status.toLowerCase()}`}>{bookingLabel(item.status)}</span>
            </div>
            <p>{new Date(item.trip.scheduledAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })} · {item.trip.vehicle.plateNumber}</p>
            {bus && item.status === "CONFIRMED" && <div className="my-bus">
              <span className="kicker"><Icon name="bus" size={15} /> YOUR BUS · LIVE</span>
              <strong>{bus.vehicle.plateNumber} · {bus.status === "IN_TRANSIT" ? "On the way" : bus.status === "BOARDING" ? "Boarding now" : "Scheduled"}</strong>
              <small>{pickupEta && pickupEta.etaMinutes !== null ? `Reaches ${pickupEta.name} in about ${pickupEta.etaMinutes} min${pickupEta.etaAt ? ` · ${new Date(pickupEta.etaAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}` : ""}` : pickupPassed && pickupStage ? `Your bus has already passed ${pickupStage.name}. Ask the SACCO about the next departure.` : bus.isFresh ? "Waiting for the driver's next GPS update." : "Live tracking starts when the driver begins the trip."}</small>
              <button type="button" onClick={() => { setFocusedTripId(bus.tripId); document.querySelector(".passenger-map-panel")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}><Icon name="map" size={16} /> SHOW ON MAP</button>
            </div>}
            <p>{seatNumbers.length ? `Seat${seatNumbers.length === 1 ? "" : "s"} ${seatNumbers.join(", ")}` : `${item.seats} seat${item.seats === 1 ? "" : "s"}`} · {money(item.fareAmountMinor, item.currency)}</p>
            {openRefund && <p className="ticket-note">Refund {openRefund.status === "REQUESTED" ? "being checked" : "approved"} · {money(openRefund.amountMinor, openRefund.currency)}</p>}
            {pass ? <div className="boarding-code">
              <span>{pass.status === "USED" ? "CODE ALREADY USED" : pass.status === "REVOKED" ? "CODE CANCELLED" : "YOUR BOARDING CODE"}</span>
              <code>{pass.token}</code>
              {pass.status === "ACTIVE" && <div className="ticket-actions"><button type="button" onClick={() => void copyPass(pass.token)}><Icon name="file" size={16} /> COPY CODE</button></div>}
            </div> : item.status === "CONFIRMED" ? <div className="ticket-actions"><button type="button" onClick={() => void issuePass(item)} disabled={passBusyId === item.id}>{passBusyId === item.id ? "GETTING…" : <><Icon name="ticket" size={16} /> GET MY CODE</>}</button></div> : null}
            {canRefund && (refundConfirmId === item.id
              ? <div className="refund-confirm"><small>This cancels your seat and asks the SACCO to send your money back.</small><div className="ticket-actions"><button type="button" onClick={() => void requestRefund(item)} disabled={refundBusyId === item.id}>{refundBusyId === item.id ? "CANCELLING…" : "YES, CANCEL"}</button><button type="button" className="plain" onClick={() => setRefundConfirmId(null)} disabled={refundBusyId === item.id}>KEEP MY SEAT</button></div></div>
              : <div className="ticket-actions"><button type="button" className="plain" onClick={() => setRefundConfirmId(item.id)}><Icon name="close" size={16} /> Cancel my seat</button></div>)}
            {item.status === "CONFIRMED" && item.trip.status === "COMPLETED" && (item.rating
              ? <div className="trip-rating rated"><span className="kicker"><Icon name="star" size={15} /> YOUR RATING</span><div className="rating-stars" aria-label={`You rated ${item.rating.stars} out of 5 stars`}>{"★".repeat(item.rating.stars)}{"☆".repeat(5 - item.rating.stars)}</div><small>Shared with the driver on {new Date(item.rating.createdAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}.</small></div>
              : <div className="trip-rating">
                  <span className="kicker"><Icon name="star" size={15} /> HOW WAS THE RIDE?</span>
                  <div className="star-input" role="radiogroup" aria-label="Choose a star rating">
                    {[1, 2, 3, 4, 5].map(n => <button key={n} type="button" role="radio" aria-checked={(draftStars[item.id] ?? 0) === n} aria-label={`${n} star${n === 1 ? "" : "s"}`} className={(draftStars[item.id] ?? 0) >= n ? "on" : ""} disabled={rateBusyId === item.id} onClick={() => setDraftStars(cur => ({ ...cur, [item.id]: n }))}>★</button>)}
                  </div>
                  <textarea className="rating-comment" rows={2} maxLength={500} placeholder="Say something about the trip (optional)" value={draftComment[item.id] ?? ""} onChange={e => setDraftComment(cur => ({ ...cur, [item.id]: e.target.value }))} />
                  <div className="ticket-actions"><button type="button" onClick={() => void submitTripRating(item)} disabled={rateBusyId === item.id || !(draftStars[item.id] ?? 0)}>{rateBusyId === item.id ? "SENDING…" : "SEND RATING"}</button></div>
                </div>
            )}
          </article>;
        })}</div> : <div className="empty">Your tickets show here after you hold a seat.</div>}
      </section>
      {saccoId.trim() && <section className="passenger-map-panel">
        {focusedTripId && <div className="map-focus" role="status"><span>Showing your bus only</span><button type="button" onClick={() => setFocusedTripId(null)}>Show all buses</button></div>}
        <Suspense fallback={<p role="status">Loading map…</p>}>
          <LiveLeafletMap
            title={focusedTripId ? "Your bus" : "Buses on the road"}
            items={mapItems}
            saccoId={saccoId.trim()}
            apiBaseUrl={apiBaseUrl}
            token={sessionToken(SESSION_KEY) ?? ""}
            emptyMessage={focusedTripId ? "Your bus has no live position yet. It appears when the driver starts the trip." : "No bus is on the road right now. Check again in a few minutes."}
            tileUrl={import.meta.env.VITE_MAP_TILE_URL}
            tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
          />
        </Suspense>
        {trackingError && <p className="error-box" role="alert">The live map could not refresh: {trackingError}. Last seen positions stay on screen.</p>}
      </section>}
      <p className="disclaimer">Seats and fares come from the SACCO’s latest records, not from GPS alone.</p>
      <section className="privacy-panel" id="privacy" aria-labelledby="privacy-title">
        <div className="privacy-heading"><span className="kicker"><Icon name="shield" size={15} /> YOUR DATA</span><h2 id="privacy-title">Your data, your choice</h2></div>
        <p className="privacy-intro">Download what this app knows about you, or delete your account. Payment and travel records stay with the SACCO because the law requires it. Your name, phone number and comments are removed.</p>
        {privacyMessage && <p className="privacy-message" role="status">{privacyMessage}</p>}
        <div className="privacy-actions">
          <button type="button" onClick={() => void downloadMyData()} disabled={exportBusy}>{exportBusy ? "PREPARING…" : <><Icon name="download" size={17} /> DOWNLOAD MY DATA</>}</button>
          <button type="button" className="plain" aria-expanded={eraseOpen} aria-controls="privacy-danger" onClick={() => { setEraseOpen(open => !open); setPrivacyMessage(null); }}>{eraseOpen ? "KEEP MY ACCOUNT" : <><Icon name="close" size={16} /> DELETE MY ACCOUNT</>}</button>
        </div>
        {eraseOpen && <div className="privacy-danger" id="privacy-danger">
          <p><strong>This cannot be undone.</strong> Deleting your account signs you out everywhere and removes your personal details. Bookings, payments and receipts stay with the SACCO as records.</p>
          <label><span className="field-label"><Icon name="lock" size={15} /> PASSWORD</span><input type="password" autoComplete="current-password" value={erasePassword} onChange={e => setErasePassword(e.target.value)} /></label>
          <label><span className="field-label">TYPE DELETE TO CONFIRM</span><input value={eraseConfirmation} onChange={e => setEraseConfirmation(e.target.value)} placeholder="DELETE" /></label>
          <div className="privacy-actions"><button type="button" className="danger" onClick={() => void deleteMyAccount()} disabled={eraseBusy}>{eraseBusy ? "DELETING…" : "YES, DELETE FOR GOOD"}</button><button type="button" className="plain" onClick={() => { setEraseOpen(false); setErasePassword(""); setEraseConfirmation(""); setPrivacyMessage(null); }} disabled={eraseBusy}>Cancel</button></div>
        </div>}
        <details className="privacy-details"><summary>What is kept after deletion?</summary><p>Payments, refunds and booking history are financial records, so they are retained for the period required by law and are not shown back to you in this app. Your phone number, display name, rating comments and queued SMS are removed. Any active hold, open payment or open refund must be finished before the account can be deleted.</p></details>
      </section>
      <section className="support-panel" id="support" aria-labelledby="support-title">
        <div className="support-heading"><span className="kicker"><Icon name="help" size={15} /> SETTINGS</span><h2 id="support-title">Settings & help</h2></div>
        <InstallApp appName="Matatu GO" className="support-install" />
        <div className="support-settings"><label htmlFor="depth-mode"><span className="field-label"><Icon name="eye" size={15} /> SCREEN LOOK</span></label><select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}><option value="standard">Normal</option><option value="enhanced">3D depth</option></select><p>3D adds shadow and depth. Booking works the same either way.</p></div>
        <div className="help-list">
          <details><summary>How do I book a seat?</summary><p>Search for your pickup and destination, choose an available trip, review the fare, then reserve a seat. Your seat is held for up to 10 minutes while you pay; a hold is not yet a travel ticket.</p></details>
          <details><summary>When is my booking confirmed?</summary><p>Wait until this app confirms your booking. An M-Pesa prompt or payment SMS by itself is not a confirmed ticket. Keep the booking reference shown on screen.</p></details>
          <details><summary>Where can I check my payments and receipts?</summary><p>Each booking under <strong>My Tickets</strong> shows the fare, seats, booking status and boarding pass. Your M-Pesa confirmation SMS is your payment receipt — this app does not re-issue it. Refunds appear on the same ticket card. If M-Pesa says you paid but the booking is still pending, keep the reference and ask the SACCO to check before paying again.</p></details>
          <details><summary>M-Pesa says I paid, but my booking is still pending. What should I do?</summary><p>Do not pay again while the first payment is being checked. Keep your booking reference and M-Pesa receipt, then ask SACCO booking staff to check the payment. Never share your M-Pesa PIN or one-time code.</p></details>
          <details><summary>Why can’t I see or edit my booking?</summary><p>My Tickets lists only bookings made by your account for the selected network. A confirmed booking cannot be edited; you can request a refund before boarding, and completed trips and past payments stay with the SACCO as financial records. Ask SACCO staff to help with anything that needs correcting.</p></details>
          <details><summary>How can I speak to someone?</summary><p>For help with a fare, seat, or payment, contact the SACCO through its official customer-service channel or visit its booking counter. This app does not currently offer live chat. Share your booking reference, but never your PIN or one-time code.</p></details>
          <details><summary>What if seats or fares change?</summary><p>Capacity and fares are checked against current server data. If a request is declined, search again and choose another available trip.</p></details>
          <details><summary>Why is my bus not on the map?</summary><p>The map plots only buses that are in transit and have reported GPS within the last 90 seconds. A scheduled or boarding bus appears once its driver starts the trip and shares location; a seat hold is not a trip yet. Use <strong>Show my bus on map</strong> on your ticket to focus it, and treat a stale position as out of date rather than an ETA.</p></details>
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
