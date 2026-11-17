import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ApiClientError, MatatuApiClient, endSession, resumeSession, sessionRejected, sessionToken, startSession } from "@matatu/api-client";
import { AssistantDock, Icon, InstallApp, Pages, usePageRoute } from "@matatu/ui";
import type { LiveTripMapItem } from "@matatu/maps";
import type { BoardingVerification, PassengerManifestItem, RatingsResponse, StaffInvitePreview, TripManifest, TripStatus, TripSummary, UserSummary, VehicleMaintenanceResponse } from "@matatu/shared-types";
import { countQueued, enqueueBreadcrumb, flushQueue, purgeTripQueue, type QueuedBreadcrumb } from "./offlineQueue.js";

const LiveLeafletMap = lazy(() => import("@matatu/maps").then(module => ({ default: module.LiveLeafletMap })));
const apiBaseUrl = import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:8080`;
const api = new MatatuApiClient({ baseUrl: apiBaseUrl });
const SESSION_KEY = "matatu_driver_session";
const DRIVER_PAGES = ["duty", "sell", "care", "manifest", "map", "help"] as const;
type DepthMode = "standard" | "enhanced";
function readDepthMode(): DepthMode { return localStorage.getItem("matatu-os-depth-mode") === "enhanced" ? "enhanced" : "standard"; }
const CREW_ROLES = ["DRIVER", "RELIEF_DRIVER", "CONDUCTOR", "TURNBOY", "INSPECTOR"];
const canBeCrew = (role: string) => CREW_ROLES.includes(role);
const CHECK_ITEMS = [
  { key: "brakes", label: "Brakes and handbrake", short: "BRAKES", icon: "brake" },
  { key: "tyres", label: "Tyres, tread and spare wheel", short: "TYRES", icon: "tyre" },
  { key: "lights", label: "Headlights, indicators and hazards", short: "LIGHTS", icon: "light" },
  { key: "horn", label: "Horn", short: "HORN", icon: "horn" },
  { key: "wipers", label: "Wipers, mirrors and windscreen", short: "WIPERS", icon: "wiper" },
  { key: "belts", label: "Seat belts on every seat", short: "BELTS", icon: "belt" },
  { key: "doors", label: "Doors, windows and emergency exits", short: "DOORS", icon: "door" },
  { key: "safety", label: "Fire extinguisher and first-aid kit", short: "FIRE KIT", icon: "fire" },
  { key: "fluids", label: "Engine oil, coolant and brake fluid", short: "OIL & WATER", icon: "oil" },
  { key: "body", label: "Bodywork, loose panels and leaks", short: "BODY", icon: "body" }
] as const;
type CheckSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
const transitions: Partial<Record<TripStatus, { label: string; next: "BOARDING" | "IN_TRANSIT" | "COMPLETED" }>> = { SCHEDULED: { label: "BOARD", next: "BOARDING" }, BOARDING: { label: "START", next: "IN_TRANSIT" }, IN_TRANSIT: { label: "END", next: "COMPLETED" } };
type CrewProfile = UserSummary & { memberships: Array<{ saccoId: string; status: string }> };
type PickupGroup = { id: string; name: string; sequence: number | null; bookings: number; seats: number; boardedSeats: number; waitingSeats: number; passengers: PassengerManifestItem[] };
function money(amountMinor: number | null | undefined, currency = "KES"): string {
  return amountMinor == null ? "—" : `${currency} ${Math.round(amountMinor / 100).toLocaleString("en-KE")}`;
}
function resolveSacco(profile: CrewProfile): string | undefined {
  const pinned = import.meta.env.VITE_SACCO_ID;
  if (pinned && profile.memberships.some(membership => membership.saccoId === pinned && membership.status === "ACTIVE")) return pinned;
  return profile.memberships.find(membership => membership.status === "ACTIVE")?.saccoId;
}

function App() {
  const [depthMode, setDepthMode] = useState<DepthMode>(readDepthMode);
  const [user, setUser] = useState<UserSummary | null>(null); const [trips, setTrips] = useState<TripSummary[]>([]); const [active, setActive] = useState<TripSummary | null>(null); const [saccoId, setSaccoId] = useState("");
  const [phone, setPhone] = useState(""); const [password, setPassword] = useState(""); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false); const [gps, setGps] = useState<"off" | "fresh" | "error">("off"); const watch = useRef<number | null>(null);
  const [inviteToken, setInviteToken] = useState(""); const [invitePassword, setInvitePassword] = useState(""); const [invitePreview, setInvitePreview] = useState<StaffInvitePreview | null>(null); const [inviteBusy, setInviteBusy] = useState(false); const [inviteError, setInviteError] = useState<string | null>(null);
  const [position, setPosition] = useState<{ tripId: string; latitude: number; longitude: number; recordedAt: string } | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [restoreState, setRestoreState] = useState<"idle" | "retrying" | "offline">("idle");
  const [manifest, setManifest] = useState<TripManifest | null>(null);
  const [manifestVersion, setManifestVersion] = useState(0);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [boardingCode, setBoardingCode] = useState("");
  const [boardingSeats, setBoardingSeats] = useState("");
  const [boardingBusy, setBoardingBusy] = useState(false);
  const [boardingError, setBoardingError] = useState<string | null>(null);
  const [boardingResult, setBoardingResult] = useState<BoardingVerification | null>(null);
  const [sellFrom, setSellFrom] = useState("");
  const [sellTo, setSellTo] = useState("");
  const [sellSeats, setSellSeats] = useState(1);
  const [sellName, setSellName] = useState("");
  const [sellPhone, setSellPhone] = useState("");
  const [sellCash, setSellCash] = useState("");
  const [sellBusy, setSellBusy] = useState(false);
  const [sellError, setSellError] = useState<string | null>(null);
  const [sellNotice, setSellNotice] = useState<string | null>(null);
  const [sellKey, setSellKey] = useState(() => crypto.randomUUID());
  const [sellFare, setSellFare] = useState<{ amountMinor: number; currency: string } | null>(null);
  const [fareAmount, setFareAmount] = useState("");
  const [fareBusy, setFareBusy] = useState(false);
  const [fareError, setFareError] = useState<string | null>(null);
  const [fareNotice, setFareNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ reference: string; token: string | null; seats: number; amountMinor: number | null; currency: string; passenger: string; from: string; to: string; boarded: boolean } | null>(null);
  const [receiptBusy, setReceiptBusy] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [ratings, setRatings] = useState<RatingsResponse | null>(null);
  const [ratingsVersion, setRatingsVersion] = useState(0);
  const [ratingsLoading, setRatingsLoading] = useState(false);
  const [checkFlags, setCheckFlags] = useState<Record<string, boolean>>(() => Object.fromEntries(CHECK_ITEMS.map(item => [item.key, true])));
  const [checkNotes, setCheckNotes] = useState<Record<string, string>>({});
  const [checkOdometer, setCheckOdometer] = useState("");
  const [checkDefects, setCheckDefects] = useState("");
  const [checkSeverity, setCheckSeverity] = useState<CheckSeverity>("MEDIUM");
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkNotice, setCheckNotice] = useState<string | null>(null);
  const [maintenance, setMaintenance] = useState<VehicleMaintenanceResponse | null>(null);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);
  const [maintenanceVersion, setMaintenanceVersion] = useState(0);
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
    if (!manifest) return;
    const stages = manifest.route.stages;
    if (!stages.length) return;
    setSellFrom(current => current && stages.some(stage => stage.id === current) ? current : stages[0]!.id);
    setSellTo(current => current && stages.some(stage => stage.id === current) ? current : (stages[stages.length - 1]?.id ?? ""));
  }, [manifest?.tripId]);
  useEffect(() => {
    setReceipt(null); setReceiptError(null); setSellError(null); setSellNotice(null);
    setSellKey(crypto.randomUUID()); setSellCash(""); setSellName(""); setSellPhone(""); setSellSeats(1); setSellFare(null);
    setFareAmount(""); setFareError(null); setFareNotice(null);
  }, [active?.id]);
  useEffect(() => {
    if (!user || !["CONDUCTOR", "DRIVER", "RELIEF_DRIVER"].includes(user.role) || !saccoId || !active || !sellFrom || !sellTo) { setSellFare(null); return; }
    const list = manifest?.route.stages ?? [];
    const from = list.find(stage => stage.id === sellFrom);
    const to = list.find(stage => stage.id === sellTo);
    if (!from || !to || from.sequence >= to.sequence) { setSellFare(null); return; }
    let cancelled = false;
    api.fareQuote(saccoId, active.routeId, sellFrom, sellTo)
      .then(quote => { if (!cancelled) setSellFare(quote.currentFare ? { amountMinor: quote.currentFare.amountMinor, currency: quote.currentFare.currency } : null); })
      .catch(() => { if (!cancelled) setSellFare(null); });
    return () => { cancelled = true; };
  }, [user?.role, saccoId, active?.routeId, sellFrom, sellTo, manifest?.tripId]);
  useEffect(() => {
    if (!user || !saccoId || (user.role !== "DRIVER" && user.role !== "RELIEF_DRIVER")) { setRatings(null); return; }
    let cancelled = false;
    setRatingsLoading(true);
    api.myDriverRatings(saccoId)
      .then(result => { if (!cancelled) setRatings(result); })
      .catch(() => { if (!cancelled) setRatings(null); })
      .finally(() => { if (!cancelled) setRatingsLoading(false); });
    return () => { cancelled = true; };
  }, [user, saccoId, ratingsVersion]);
  useEffect(() => {
    if (!user || !saccoId) { setMaintenance(null); return; }
    let cancelled = false;
    setMaintenanceLoading(true);
    api.vehicleMaintenance(saccoId)
      .then(result => { if (!cancelled) setMaintenance(result); })
      .catch(() => { if (!cancelled) setMaintenance(null); })
      .finally(() => { if (!cancelled) setMaintenanceLoading(false); });
    return () => { cancelled = true; };
  }, [user, saccoId, maintenanceVersion]);
  useEffect(() => {
    setCheckFlags(Object.fromEntries(CHECK_ITEMS.map(item => [item.key, true])));
    setCheckNotes({});
    setCheckOdometer("");
    setCheckDefects("");
    setCheckSeverity("MEDIUM");
    setCheckError(null);
    setCheckNotice(null);
  }, [active?.id]);
  useEffect(() => {
    const flushCurrent = () => { const context = activeContext.current; if (context) void flushTripQueue(context.tripId, context.saccoId); };
    window.addEventListener("online", flushCurrent);
    const interval = window.setInterval(flushCurrent, 30_000);
    return () => { window.removeEventListener("online", flushCurrent); window.clearInterval(interval); };
  }, []);
  async function restoreProfile() {
    try {
      const profile = await api.me();
      if (!canBeCrew(profile.role)) { signOut(); setError("Use a crew account issued by your SACCO to access this app."); return; }
      setUser(profile);
      setRestoreState("idle");
      const id = resolveSacco(profile);
      if (id) { setSaccoId(id); void loadTrips(id, profile.role); }
    } catch (cause) {
      if (sessionRejected(cause)) { signOut(); return; }
      setRestoreState("offline");
    }
  }
  useEffect(() => { if (resumeSession(api, SESSION_KEY)) void restoreProfile(); return () => { if (watch.current !== null) navigator.geolocation?.clearWatch(watch.current); }; }, []);
  async function loadTrips(id: string, role: UserSummary["role"]) { setLoading(true); setError(null); try { const result = await api.trips(id); setTrips(result); const selected = result.find(t => t.status === "IN_TRANSIT") ?? result.find(t => t.id === active?.id) ?? result[0] ?? null; setActive(selected); for (const trip of result) { if (trip.status === "IN_TRANSIT") void flushTripQueue(trip.id, id); else void purgeTripQueue(trip.id); } if (selected?.status === "IN_TRANSIT" && (role === "DRIVER" || role === "RELIEF_DRIVER")) { startGps(selected, id); setQueuedCount(await countQueued(selected.id)); } else if (watch.current !== null) { navigator.geolocation?.clearWatch(watch.current); watch.current = null; setGps("off"); setQueuedCount(0); } } catch (cause) { setError(cause instanceof ApiClientError ? cause.message : "Unable to load assigned trips"); } finally { setLoading(false); } }
  async function login(event: React.FormEvent) { event.preventDefault(); setLoading(true); setError(null); try { const result = await api.login(phone, password); if (!canBeCrew(result.user.role)) throw new Error("Use a crew account issued by your SACCO to access this app."); startSession(api, SESSION_KEY, result); const profile = await api.me(); setUser(profile); const id = resolveSacco(profile); if (!id) throw new Error("No active SACCO membership is assigned to this account"); setSaccoId(id); await loadTrips(id, profile.role); } catch (cause) { setError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to sign in"); } finally { setLoading(false); } }
  async function checkInvite(event: React.FormEvent) {
    event.preventDefault();
    setInviteBusy(true); setInviteError(null);
    try {
      setInvitePreview(await api.previewStaffInvite(inviteToken.trim()));
    } catch (cause) {
      setInvitePreview(null);
      setInviteError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to check that invite code");
    } finally {
      setInviteBusy(false);
    }
  }
  async function activateInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!invitePreview) return;
    setInviteBusy(true); setInviteError(null);
    try {
      const result = await api.acceptStaffInvite({ token: inviteToken.trim(), password: invitePassword });
      if (!canBeCrew(result.user.role)) throw new Error(`This invite is for a ${result.user.role.replace("_", " ").toLowerCase()}. Activate it from the SACCO Admin app instead.`);
      startSession(api, SESSION_KEY, result);
      setUser(result.user); setSaccoId(result.saccoId);
      setInviteToken(""); setInvitePassword(""); setInvitePreview(null);
      await loadTrips(result.saccoId, result.user.role);
    } catch (cause) {
      setInviteError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to activate the invite");
    } finally {
      setInviteBusy(false);
    }
  }
  function signOut() { if (watch.current !== null) navigator.geolocation?.clearWatch(watch.current); endSession(api, SESSION_KEY); setUser(null); setActive(null); setTrips([]); setPosition(null); setQueuedCount(0); setQueueNotice(null); setQueueBusy(false); setManifest(null); setManifestError(null); setBoardingResult(null); setBoardingError(null); setRatings(null); setRatingsLoading(false); setMaintenance(null); setCheckNotice(null); setCheckError(null); setError(null); setSaccoId(""); setGps("off"); }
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
  async function sellTicket(event: React.FormEvent) {
    event.preventDefault();
    if (!active || !saccoId) return;
    const stages = manifest?.route.stages ?? [];
    const from = stages.find(stage => stage.id === sellFrom);
    const to = stages.find(stage => stage.id === sellTo);
    if (!from || !to || from.sequence >= to.sequence) { setSellError("Choose a pickup stage before the destination."); return; }
    if (!sellFare) { setSellError("No approved fare is active for this journey. Check with your SACCO before selling."); return; }
    const expectedMinor = sellFare.amountMinor * sellSeats;
    const cashMinor = sellCash.trim() ? Math.round(Number(sellCash.replace(/[,\s]/g, "")) * 100) : null;
    if (cashMinor !== null && !Number.isFinite(cashMinor)) { setSellError("Enter the cash received in shillings, for example 150."); return; }
    if (cashMinor !== null && cashMinor < expectedMinor) { setSellError(`That cash is short by ${money(expectedMinor - cashMinor, sellFare.currency)}. Collect at least ${money(expectedMinor, sellFare.currency)}.`); return; }
    setSellBusy(true); setSellError(null); setSellNotice(null); setReceiptError(null);
    try {
      const result = await api.createWalkInBooking(saccoId, active.id, {
        seats: sellSeats,
        idempotencyKey: sellKey,
        fromStageId: sellFrom,
        toStageId: sellTo,
        passengerPhone: sellPhone.trim(),
        ...(sellName.trim() ? { passengerName: sellName.trim() } : {}),
        cashCollectedMinor: expectedMinor
      });
      setReceipt({
        reference: result.booking.reference,
        token: result.boardingPass?.token ?? null,
        seats: result.booking.seats,
        amountMinor: expectedMinor,
        currency: sellFare.currency,
        passenger: sellName.trim() || "Walk-in passenger",
        from: from.name,
        to: to.name,
        boarded: false
      });
      setSellNotice(result.idempotent ? "That sale was already recorded. The same receipt is shown again." : "Ticket sold. A receipt SMS is queued to the passenger.");
      setSellKey(crypto.randomUUID());
      setSellName(""); setSellPhone(""); setSellCash(""); setSellSeats(1);
      setManifestVersion(value => value + 1);
    } catch (cause) {
      setSellError(cause instanceof ApiClientError ? cause.message : "The ticket could not be sold. Check the connection and try again.");
    } finally {
      setSellBusy(false);
    }
  }
  async function saveFare() {
    if (!active || !saccoId || !sellStagesValid) return;
    const kes = Number(fareAmount.replace(/[,\s]/g, ""));
    if (!Number.isFinite(kes) || kes <= 0) { setFareError("Enter the fare in shillings, for example 150."); return; }
    const amountMinor = Math.round(kes * 100);
    setFareBusy(true); setFareError(null); setFareNotice(null);
    try {
      await api.createFare(saccoId, active.routeId, { fromStageId: sellFrom, toStageId: sellTo, amountMinor, currency: "KES", daysOfWeek: [0, 1, 2, 3, 4, 5, 6] });
      const quote = await api.fareQuote(saccoId, active.routeId, sellFrom, sellTo).catch(() => null);
      setSellFare(quote?.currentFare ? { amountMinor: quote.currentFare.amountMinor, currency: quote.currentFare.currency } : { amountMinor, currency: "KES" });
      setFareAmount("");
      setFareNotice(`Fare set to ${money(amountMinor, "KES")} for this journey.`);
    } catch (cause) {
      setFareError(cause instanceof ApiClientError || cause instanceof Error ? cause.message : "Unable to save the fare");
    } finally {
      setFareBusy(false);
    }
  }
  async function boardReceipt() {
    if (!active || !saccoId || !receipt?.token || receipt.boarded) return;
    setReceiptBusy(true); setReceiptError(null);
    try {
      const result = await api.verifyBoardingPass(saccoId, active.id, { token: receipt.token });
      setReceipt(current => current ? { ...current, boarded: true } : current);
      setSellNotice(result.alreadyBoarded ? "That ticket was already checked in." : "Boarded. The manifest is updated.");
      setManifestVersion(value => value + 1);
    } catch (cause) {
      setReceiptError(cause instanceof ApiClientError ? cause.message : "Boarding could not be confirmed. Check the connection.");
    } finally {
      setReceiptBusy(false);
    }
  }
  async function copyReceiptCode() {
    if (!receipt?.token) { setReceiptError("This ticket has no boarding code yet."); return; }
    try {
      await navigator.clipboard.writeText(receipt.token);
      setSellNotice("Boarding code copied. Send it to the passenger's phone.");
    } catch {
      setReceiptError("This device blocked copying. Read the code to the passenger instead.");
    }
  }
  async function submitVehicleCheck(event: React.FormEvent) {
    event.preventDefault();
    if (!active || !saccoId) return;
    const failed = CHECK_ITEMS.filter(item => checkFlags[item.key] === false);
    const odometerValue = checkOdometer.trim() ? Number(checkOdometer.replace(/[,\s]/g, "")) : undefined;
    if (odometerValue !== undefined && (!Number.isFinite(odometerValue) || odometerValue < 0)) {
      setCheckError("Enter the odometer in kilometres, for example 125400.");
      return;
    }
    setCheckBusy(true); setCheckError(null); setCheckNotice(null);
    try {
      const result = await api.recordVehicleCheck(saccoId, active.vehicleId, {
        tripId: active.id,
        ...(odometerValue !== undefined ? { odometerKm: Math.round(odometerValue) } : {}),
        items: CHECK_ITEMS.map(item => ({
          key: item.key,
          label: item.label,
          ok: checkFlags[item.key] !== false,
          ...(checkNotes[item.key]?.trim() ? { note: checkNotes[item.key]!.trim() } : {})
        })),
        ...(checkDefects.trim() ? { defects: checkDefects.trim() } : {}),
        severity: checkSeverity
      });
      setCheckNotice(result.incidentId
        ? `Check saved. ${failed.length > 0 ? `${failed.length} failed item${failed.length === 1 ? "" : "s"} and ` : ""}your defect report was sent to the SACCO manager.`
        : "Check saved. This vehicle is cleared for the trip.");
      setCheckFlags(Object.fromEntries(CHECK_ITEMS.map(item => [item.key, true])));
      setCheckNotes({}); setCheckOdometer(""); setCheckDefects(""); setCheckSeverity("MEDIUM");
      setMaintenanceVersion(value => value + 1);
    } catch (cause) {
      setCheckError(cause instanceof ApiClientError ? cause.message : "The vehicle check could not be saved. Check the connection and try again.");
    } finally {
      setCheckBusy(false);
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
  const { page, navigate } = usePageRoute(DRIVER_PAGES, "duty");
  if (!user) return <main className="auth"><div className="auth-stack">
    {restoreState !== "idle" && <div className="restore-banner" role="alert"><Icon name="warn" size={15} /> You are still signed in on this device — the crew app just cannot be reached right now.<button type="button" disabled={restoreState === "retrying"} onClick={() => { setRestoreState("retrying"); void restoreProfile(); }}>{restoreState === "retrying" ? "Trying…" : "Try again"}</button></div>}
    <form onSubmit={login} className="login"><span className="mark">M</span><span className="kicker">CREW APP</span><h1>Sign in</h1><p>Use your SACCO account.</p><label>Phone<input value={phone} onChange={e => setPhone(e.target.value)} inputMode="tel" required /></label><label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>{error && <b className="error">{error}</b>}<button disabled={loading}>{loading ? "WAIT…" : "SIGN IN"}</button></form>
    <form onSubmit={invitePreview ? activateInvite : checkInvite} className="login invite-activation">
      <span className="kicker">NEW CREW</span>
      <h2>Join SACCO</h2>
      <p>Type your code. Choose a password.</p>
      <label>Code<input placeholder="XXXX-XXXX-XXXX-XXXX" autoComplete="one-time-code" value={inviteToken} onChange={event => { setInviteToken(event.target.value.toUpperCase()); setInvitePreview(null); setInviteError(null); }} required /></label>
      {invitePreview && <div className="invite-preview" role="status"><strong>{invitePreview.saccoName}</strong><span>{invitePreview.displayName} · {invitePreview.phoneMasked} · expires {new Date(invitePreview.expiresAt).toLocaleDateString("en-KE", { dateStyle: "medium" })}</span></div>}
      {invitePreview && <label>Password<input type="password" minLength={8} autoComplete="new-password" value={invitePassword} onChange={event => setInvitePassword(event.target.value)} required /></label>}
      {inviteError && <b className="error" role="alert">{inviteError}</b>}
      <button disabled={inviteBusy || !inviteToken.trim() || (invitePreview !== null && invitePassword.length < 8)}>{inviteBusy ? "WAIT…" : invitePreview ? "JOIN" : "CHECK"}</button>
      {invitePreview && <button type="button" className="text-button" onClick={() => { setInvitePreview(null); setInviteError(null); }}>BACK</button>}
    </form>
    <InstallApp appName="Matatu OS Crew" compact />
  </div></main>;
  const isDriver = user.role === "DRIVER";
  const isRelief = user.role === "RELIEF_DRIVER";
  const isConductor = user.role === "CONDUCTOR";
  const isTurnboy = user.role === "TURNBOY";
  const isInspector = user.role === "INSPECTOR";
  const canDrive = isDriver || isRelief;
  const canSell = isConductor || canDrive;
  const roleTitle = isDriver ? "DRIVER" : isRelief ? "RELIEF DRIVER" : isConductor ? "CONDUCTOR" : isTurnboy ? "TURNBOY" : "INSPECTOR";
  const action = active && canDrive ? transitions[active.status] : undefined;
  const actionTiles = [
    { href: "#duty", icon: "flag", label: "TRIP" },
    ...(canSell ? [{ href: "#sell", icon: "ticket", label: "SELL" }] : []),
    { href: "#manifest", icon: "door", label: isTurnboy || isInspector ? "PICK UP" : "BOARD" },
    { href: "#care", icon: "shield", label: "CHECK" },
    ...(canDrive ? [{ href: "#map", icon: "pin", label: "GPS" }] : []),
    { href: "#help", icon: "help", label: "HELP" }
  ];
  const activeTripCount = trips.filter(trip => trip.status === "BOARDING" || trip.status === "IN_TRANSIT").length;
  const nextTrip = trips.filter(trip => trip.status === "SCHEDULED").sort((first, second) => Date.parse(first.scheduledAt) - Date.parse(second.scheduledAt))[0];
  const pickupBoard = (() => {
    if (!manifest) return [] as PickupGroup[];
    const claimed = new Set<string>();
    const groups: Array<{ id: string; name: string; sequence: number | null; passengers: PassengerManifestItem[] }> = [];
    for (const stage of manifest.route.stages) {
      const passengers = manifest.passengers.filter(passenger => !claimed.has(passenger.bookingReference) && (passenger.fromStageId === stage.id || (passenger.fromStageId === null && passenger.fromStage === stage.name)));
      passengers.forEach(passenger => claimed.add(passenger.bookingReference));
      if (passengers.length) groups.push({ id: stage.id, name: stage.name, sequence: stage.sequence, passengers });
    }
    const unmatched = manifest.passengers.filter(passenger => !claimed.has(passenger.bookingReference));
    if (unmatched.length) groups.push({ id: "unmatched", name: "Other pickup points", sequence: null, passengers: unmatched });
    return groups.map(group => ({
      id: group.id,
      name: group.name,
      sequence: group.sequence,
      bookings: group.passengers.length,
      seats: group.passengers.reduce((total, passenger) => total + passenger.seats, 0),
      boardedSeats: group.passengers.reduce((total, passenger) => total + passenger.boardedSeatNumbers.length, 0),
      waitingSeats: group.passengers.reduce((total, passenger) => total + passenger.seats - passenger.boardedSeatNumbers.length, 0),
      passengers: group.passengers
    }));
  })();
  const nextPickup = pickupBoard.find(group => group.waitingSeats > 0);
  const routeStages = manifest?.route.stages ?? [];
  const sellFromStage = routeStages.find(stage => stage.id === sellFrom);
  const sellStagesValid = Boolean(sellFromStage && routeStages.some(stage => stage.id === sellTo && stage.sequence > sellFromStage.sequence));
  const destinationStages = routeStages.filter(stage => sellFromStage && stage.sequence > sellFromStage.sequence);
  const sellExpectedMinor = sellFare ? sellFare.amountMinor * sellSeats : null;
  const sellCashMinor = sellCash.trim() ? Math.round(Number(sellCash.replace(/[,\s]/g, "")) * 100) : null;
  const sellChangeMinor = sellExpectedMinor !== null && sellCashMinor !== null && Number.isFinite(sellCashMinor) ? sellCashMinor - sellExpectedMinor : null;
  const takings = (() => {
    if (!manifest) return null;
    let cashMinor = 0, cashSeats = 0, appMinor = 0, appSeats = 0;
    for (const passenger of manifest.passengers) {
      if (passenger.source === "WALK_IN_CASH") { cashMinor += passenger.fareAmountMinor ?? 0; cashSeats += passenger.seats; }
      else { appMinor += passenger.fareAmountMinor ?? 0; appSeats += passenger.seats; }
    }
    return { cashMinor, cashSeats, appMinor, appSeats, currency: manifest.summary.currency ?? "KES" };
  })();
  const activeMaintenance = maintenance?.vehicles.find(vehicle => vehicle.id === active?.vehicleId) ?? null;
  const activeOpenDefects = maintenance?.openDefects.filter(item => item.vehicleId === active?.vehicleId) ?? [];
  const activeChecks = (maintenance?.recentChecks ?? []).filter(check => check.vehicleId === active?.vehicleId).slice(0, 3);
  const activeServices = (maintenance?.recentServices ?? []).filter(record => record.vehicleId === active?.vehicleId).slice(0, 2);
  const failedCheckCount = CHECK_ITEMS.filter(item => checkFlags[item.key] === false).length;
  const helpEntries = (() => {
    const vehicleCheck = {
      question: "How do I check the vehicle before a trip?",
      answer: "Open Vehicle care on the trip you are working. Confirm all ten items, record the odometer if it is due, and submit. Any item you clear as failed, or a message you write for the manager, opens a defect report in the SACCO incident queue."
    };
    const defectReport = {
      question: "How do I report a defect to the manager?",
      answer: "Clear the affected item as failed on the pre-trip check and describe it in the message to the manager. The report reaches the SACCO administrator's incident queue immediately. For an emergency, follow your SACCO's safety procedure first, then record it when it is safe."
    };
    if (isDriver) return [
      { question: "Where do I check payments and collections?", answer: "When no conductor is on board you can sell walk-in tickets from the sell panel, and the cash you collect appears in the trip takings. Seats already paid on the passenger app are shown separately. The SACCO administrator sees verified collections under Payment transactions in Admin." },
      { question: "Why can't I see or edit some records?", answer: "You see only trips assigned to you and the manifest for the open trip. Trip status can be updated only by the assigned driver or a relief driver assigned to the vehicle, and passenger payments, fares and completed trips are SACCO records that cannot be edited here. Boarding and sales actions are logged against your account." },
      { question: "Why is my bus not on the map?", answer: "The map plots your trip only while it is in transit and your device is sending GPS. Check the GPS reporting card for Live, Standby or Check, allow location permission and keep the app open; saved points upload when the network returns. Scheduled, boarding and completed trips are not plotted." },
      vehicleCheck,
      defectReport,
      { question: "Who can see my location?", answer: "Passengers signed into this SACCO's network can see positions for buses marked in transit. Other operational views require SACCO access. Sign out on shared devices." }
    ];
    if (isRelief) return [
      { question: "How does relief takeover work?", answer: "Your SACCO assigns you to a vehicle. Any open trip running on that vehicle appears here, and you can start, complete or report GPS on it. The first GPS report and every status change are recorded as a relief takeover alongside the primary driver." },
      { question: "Where do I check payments and collections?", answer: "If no conductor is on board you can sell walk-in tickets and see the cash you collected in the trip takings. When a conductor is working, fares stay with them. The SACCO administrator sees verified collections under Payment transactions in Admin." },
      { question: "Why can't I see or edit some records?", answer: "You see trips on vehicles assigned to you, not every SACCO trip. Fares, passenger payments and completed trips cannot be edited here; corrections go through a refund or the SACCO administrator." },
      { question: "Why is the bus not on the map?", answer: "The map plots the trip only while it is in transit and your device is reporting GPS. Allow location permission and keep the app open; queued points upload when the network returns." },
      vehicleCheck,
      defectReport
    ];
    if (isConductor) return [
      { question: "Where do I check payments and collections?", answer: "The sell panel shows Cash on hand for this trip, and each receipt records the fare and change at the point of sale. The takings split walk-in cash from seats already paid on the passenger app. Match cash to the receipts on the manifest before handover; the SACCO administrator sees verified payments in Admin." },
      { question: "Why can't I see or edit some records?", answer: "Your trip list shows only scheduled, boarding and in-transit trips in this SACCO, so completed trips drop off. Fares come from the SACCO's approved price list and app bookings cannot be edited, while trip status belongs to the driver. Corrections go through a refund or the SACCO administrator — not by changing history." },
      { question: "Why is the bus not on the map?", answer: "The map plots only trips in transit whose driver is reporting GPS. A boarding trip, a conductor session, or a driver without location permission shows no marker; ask the driver to check the GPS status on their own screen." },
      { question: "How do I sell a ticket on the road?", answer: "Pick the stage where the passenger is boarding and where they are getting off. The fare the SACCO approved appears with the change due. Enter the passenger's phone number, take the cash, and confirm. The passenger gets a receipt SMS with a boarding code, and the ticket shows on this screen for you to check at the door." },
      { question: "How do I check a boarding pass?", answer: "Use the code from the passenger's ticket or press Mark boarded on the receipt you just issued. Confirmed boardings update the manifest immediately, and re-checking a ticket shows that it was already boarded." },
      { question: "How do I hand over cash at the end of the trip?", answer: "The takings show the cash you collected from walk-in tickets separately from seats already paid on the passenger app. Count the cash against Cash on hand, match it to the receipts on the manifest, then follow your SACCO's handover procedure." },
      vehicleCheck,
      defectReport
    ];
    if (isTurnboy) return [
      { question: "Where do I check payments and collections?", answer: "Cash and fares are not shown in the turnboy view. The conductor or driver collects fares, and the SACCO administrator reconciles verified collections in Admin. Your job is the door and the manifest." },
      { question: "Why can't I see fares or edit records?", answer: "Your trip list shows open trips only, and fare amounts are hidden so revenue stays with the conductor, driver and SACCO office. App bookings and fares cannot be edited; trip status belongs to the driver. You can verify boarding, which is logged against your account." },
      { question: "Why is the bus not on the map?", answer: "The map plots only trips in transit whose driver is reporting GPS. The turnboy view does not share location; ask the driver to check the GPS status on their own screen." },
      { question: "How do I check a passenger at the door?", answer: "Find the passenger on the pickup board or manifest, then paste their boarding code into Verify boarding pass. Confirm the seat numbers against the ticket. A passenger who is not on the manifest should not board until the conductor or driver resolves it." },
      { question: "What should I check before loading?", answer: "Work through the pre-trip check with the driver, confirm every booked passenger is on the pickup board, and keep the doors and exits clear. Report any unsafe condition before the bus moves." },
      defectReport
    ];
    return [
      { question: "Where do I check payments and collections?", answer: "This is the compliance view. Passenger fares and takings are hidden so inspection stays independent of revenue. The SACCO administrator sees verified collections under Payment transactions in Admin." },
      { question: "Why can't I see fares or edit records?", answer: "Your trip list shows open trips only, and fare amounts are hidden. You can read the manifest and verify boarding passes, but fares, app bookings and trip status cannot be changed here. Every boarding action is logged against your account." },
      { question: "Why is the bus not on the map?", answer: "The map plots only trips in transit whose driver is reporting GPS. The inspector view does not share location; ask the driver to check the GPS status on their own screen." },
      { question: "What can I inspect?", answer: "The manifest shows confirmed passengers, seats, pickup and drop-off stages, and boarding status. Compare it with the passengers on board, verify a boarding pass at the door, and record the pre-trip check. Report anything unsafe to the SACCO manager." },
      vehicleCheck,
      defectReport
    ];
  })();
  const mapItems: LiveTripMapItem[] = canDrive && active?.status === "IN_TRANSIT" ? [{
    tripId: active.id,
    status: active.status,
    route: { name: "Your assigned trip" },
    vehicle: { fleetNumber: "Your assigned vehicle" },
    location: position?.tripId === active.id ? { latitude: position.latitude, longitude: position.longitude, recordedAt: position.recordedAt } : null,
    isFresh: gps === "fresh" && position?.tripId === active.id
  }] : [];
  return <div className="driver-shell">
    {saccoId.trim() && <AssistantDock saccoId={saccoId.trim()} client={api} subtitle="Crew assistant" suggestions={["What is my next trip?", "Show the manifest", "Report a breakdown"]} />}
    <div className="driver-topbar">
      <a className="driver-brand" href="#duty" onClick={() => navigate("duty")}><span>M</span> MATATU <strong>{roleTitle}</strong></a>
      <div className="driver-topbar-actions">
        <div className="connection"><span className="dot" /> {canDrive ? <span className={`gps ${gps}`}>GPS {gps === "fresh" ? "LIVE" : gps === "error" ? "OFF" : "WAIT"}</span> : <span className="gps">ONLINE</span>}</div>
        <span className="driver-avatar" aria-label={`Signed in as ${user.displayName}`}>{user.displayName.slice(0, 1).toUpperCase()}</span>
      </div>
    </div>
    <main className="mobile driver-dashboard" id="driver-dashboard">
      <header className="driver-page-heading action-head">
        <div className="action-id"><span className="role-badge"><Icon name={canDrive ? "bus" : isConductor ? "ticket" : "door"} size={26} /></span><div><h1>{user.displayName.split(" ")[0]}</h1><p>{roleTitle}</p></div></div>
        <button className="icon-button" onClick={signOut} aria-label="Sign out"><Icon name="exit" size={20} /></button>
      </header>
      {error && <div className="error-box" role="alert">{error}</div>}
      <nav className="action-nav" aria-label="Quick actions">
        {actionTiles.map(tile => <a className={`action-tile ${page === tile.href.slice(1) ? "active" : ""}`} aria-current={page === tile.href.slice(1) ? "page" : undefined} href={tile.href} key={`${tile.href}-${tile.label}`} onClick={() => navigate(tile.href.slice(1))}><Icon name={tile.icon} size={26} /><span>{tile.label}</span></a>)}
      </nav>
      <section className={page === "duty" ? "driver-stats" : "driver-stats page-hidden"} aria-label="Trip summary">
        <article className="driver-stat"><span><Icon name="bus" size={14} /> TRIPS</span><strong>{trips.length}</strong><small>Assigned</small></article>
        <article className="driver-stat"><span><Icon name="flag" size={14} /> ON ROAD</span><strong>{activeTripCount}</strong><small>Moving now</small></article>
        {canDrive
          ? <article className="driver-stat"><span><Icon name="pin" size={14} /> GPS</span><strong>{gps === "fresh" ? "LIVE" : gps === "error" ? "OFF" : "WAIT"}</strong><small>{queuedCount > 0 ? `${queuedCount} waiting` : gps === "fresh" ? "Sending" : gps === "error" ? "Allow location" : "Starts with trip"}</small></article>
          : isConductor
            ? <article className="driver-stat"><span><Icon name="cash" size={14} /> CASH</span><strong>{takings ? money(takings.cashMinor, takings.currency) : "—"}</strong><small>{takings ? `${takings.cashSeats} seats` : "Walk-in"}</small></article>
            : <article className="driver-stat"><span><Icon name="door" size={14} /> BOARDED</span><strong>{manifest ? `${manifest.summary.totalBoardedSeats}/${manifest.summary.totalSeatsBooked}` : "—"}</strong><small>{activeOpenDefects.length > 0 ? `${activeOpenDefects.length} defects` : "No defects"}</small></article>}
        <article className="driver-stat"><span><Icon name="clock" size={14} /> NEXT</span><strong>{nextTrip ? new Date(nextTrip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" }) : "—"}</strong><small>{nextTrip ? "Scheduled" : "None"}</small></article>
      </section>
      <section className="driver-layout">
        <div className="driver-primary">
          <Pages active={page}>
          <div id="duty">
          <section className="driver-panel assigned-panel">
            <div className="section-head"><div><span className="kicker">TRIP</span><h2>Your bus</h2></div><button className="icon-button" aria-label="Refresh trips" onClick={() => void loadTrips(saccoId, user.role)} disabled={loading}><Icon name="refresh" size={18} /></button></div>
            {active ? <article className="trip-card"><div className="trip-top"><span className={`state ${active.status.toLowerCase()}`}>{active.status.replace("_", " ")}</span></div><h2>{manifest?.vehicle.plateNumber ?? activeMaintenance?.plateNumber ?? active.vehicleId.slice(0, 8)}</h2><p className="muted">{new Date(active.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}{isRelief ? " · COVERING" : ""}</p>{action && <button className="primary big-action" onClick={() => void changeStatus(action.next)} disabled={loading}><Icon name={action.next === "COMPLETED" ? "flag" : "play"} size={20} /><span>{loading ? "WAIT…" : action.label}</span></button>}{!canDrive && active.status !== "COMPLETED" && <p className="muted">Driver changes trip status.</p>}{isRelief && <p className="muted">Takeover is recorded.</p>}{active.status === "COMPLETED" && <div className="completed">✓ DONE · Drive safely</div>}</article> : <div className="empty">{loading ? "Loading…" : isRelief ? "No open trip on your bus." : canDrive ? "No trip for you yet." : "No open trip now."}</div>}
          </section>
          </div>
          <div id="sell">
          {canSell ? <section className="driver-panel conductor-panel">
            <div className="section-head"><div><span className="kicker">SELL</span><h2>Ticket</h2></div>{takings && <span className="badge"><Icon name="cash" size={14} /> {money(takings.cashMinor, takings.currency)}</span>}</div>
            {active ? <>
              <form className="sell-form" onSubmit={event => void sellTicket(event)}>
                <div className="stage-pick">
                  <span className="pick-label"><Icon name="pin" size={16} /> 1 PICK UP</span>
                  <div className="stage-chips">{routeStages.map(stage => <button type="button" key={stage.id} className={`chip ${sellFrom === stage.id ? "on" : ""}`} onClick={() => { setSellFrom(stage.id); const later = routeStages.filter(item => item.sequence > stage.sequence); if (!later.some(item => item.id === sellTo)) setSellTo(later[later.length - 1]?.id ?? ""); }}><b>{stage.sequence}</b><span>{stage.name}</span></button>)}</div>
                </div>
                <div className="stage-pick">
                  <span className="pick-label"><Icon name="flag" size={16} /> 2 DROP</span>
                  <div className="stage-chips">{destinationStages.length ? destinationStages.map(stage => <button type="button" key={stage.id} className={`chip ${sellTo === stage.id ? "on" : ""}`} onClick={() => setSellTo(stage.id)}><b>{stage.sequence}</b><span>{stage.name}</span></button>) : <span className="pick-empty">Pick 1 first</span>}</div>
                </div>
                <div className="sell-row">
                  <div className="seat-stepper"><span><Icon name="person" size={16} /> SEATS</span><div><button type="button" aria-label="One seat less" onClick={() => setSellSeats(seats => Math.max(1, seats - 1))}>−</button><strong>{sellSeats}</strong><button type="button" aria-label="One seat more" onClick={() => setSellSeats(seats => Math.min(20, seats + 1))}>+</button></div></div>
                  <div className="big-field"><span><Icon name="cash" size={16} /> CASH</span><div className="cash-row"><input aria-label="Cash received in shillings" inputMode="decimal" value={sellCash} onChange={event => setSellCash(event.target.value)} placeholder={sellExpectedMinor !== null ? String(Math.round(sellExpectedMinor / 100)) : "150"} /><button type="button" className="quick-cash" disabled={sellExpectedMinor === null} onClick={() => setSellCash(String(Math.round((sellExpectedMinor ?? 0) / 100)))}>EXACT</button></div></div>
                </div>
                <label className="big-field"><span><Icon name="phone" size={16} /> PHONE</span><input inputMode="tel" value={sellPhone} onChange={event => setSellPhone(event.target.value)} placeholder="07xx xxx xxx" autoComplete="off" required /></label>
                <label className="big-field"><span>NAME · OPTIONAL</span><input value={sellName} onChange={event => setSellName(event.target.value)} placeholder="Mama Njeri" autoComplete="off" /></label>
                <div className={`sell-fare ${sellFare ? "" : "missing"}`}>
                  <span>FARE</span>
                  <strong>{sellFare ? money(sellExpectedMinor, sellFare.currency) : "NO FARE"}</strong>
                  <small>{sellFare ? `${money(sellFare.amountMinor, sellFare.currency)} × ${sellSeats}${sellChangeMinor !== null && sellChangeMinor >= 0 ? ` · CHANGE ${money(sellChangeMinor, sellFare.currency)}` : ""}` : canDrive ? "Set the fare below" : "Ask the SACCO office"}</small>
                </div>
                <button className="primary big-action" type="submit" disabled={sellBusy || !sellStagesValid || !sellPhone.trim() || !sellFare}><Icon name="ticket" size={20} /><span>{sellBusy ? "WAIT…" : "TAKE CASH"}</span></button>
                {sellError && <div className="error-box" role="alert">{sellError}</div>}
                {sellNotice && <p className="sell-notice" role="status">{sellNotice}</p>}
              </form>
              {canDrive && active && sellStagesValid && <div className="fare-editor">
                <div className="fare-editor-head"><span className="kicker">FARE</span><strong>Set this journey's fare</strong></div>
                <div className="fare-editor-row">
                  <label className="big-field"><span><Icon name="cash" size={16} /> AMOUNT (KES)</span><input inputMode="decimal" value={fareAmount} onChange={event => setFareAmount(event.target.value)} placeholder={sellFare ? String(Math.round(sellFare.amountMinor / 100)) : "150"} autoComplete="off" /></label>
                  <button type="button" className="primary fare-save" onClick={() => void saveFare()} disabled={fareBusy || !fareAmount.trim()}>{fareBusy ? "WAIT…" : "SAVE FARE"}</button>
                </div>
                <p className="fare-editor-hint">Applies every day from now for {sellFromStage?.name} → {destinationStages.find(stage => stage.id === sellTo)?.name ?? "destination"}. Talk to the SACCO office if the amount is wrong.</p>
                {fareError && <div className="error-box" role="alert">{fareError}</div>}
                {fareNotice && <p className="sell-notice" role="status">{fareNotice}</p>}
              </div>}
              {receipt && <div className="sell-receipt" role="status">
                <span className="kicker">RECEIPT</span>
                <strong className="sell-reference">{receipt.reference}</strong>
                <p>{receipt.passenger} · {receipt.seats} SEATS · {receipt.from} → {receipt.to}</p>
                <p className="sell-paid"><Icon name="cash" size={16} /> {money(receipt.amountMinor, receipt.currency)}</p>
                {receipt.token && <code className="sell-code">{receipt.token}</code>}
                {receiptError && <div className="error-box" role="alert">{receiptError}</div>}
                <div className="sell-receipt-actions">
                  <button type="button" className="text-button" onClick={() => void copyReceiptCode()} disabled={!receipt.token}>COPY</button>
                  <button type="button" className="primary" onClick={() => void boardReceipt()} disabled={receiptBusy || receipt.boarded || !receipt.token}>{receipt.boarded ? "BOARDED ✓" : receiptBusy ? "WAIT…" : "BOARD"}</button>
                </div>
              </div>}
              <div className="takings" aria-label="Trip cash">
                <div><span><Icon name="cash" size={14} /> CASH</span><strong>{takings ? money(takings.cashMinor, takings.currency) : "—"}</strong><small>{takings ? `${takings.cashSeats} seats` : "Walk-in"}</small></div>
                <div><span><Icon name="phone" size={14} /> APP</span><strong>{takings ? money(takings.appMinor, takings.currency) : "—"}</strong><small>{takings ? `${takings.appSeats} seats` : "—"}</small></div>
              </div>
            </> : <div className="empty">Pick a trip first.</div>}
          </section> : <div className="empty">Selling walk-in tickets is not part of your role.</div>}
          </div>
          <div id="care">
          <section className="driver-panel vehicle-care-panel">
            <div className="section-head"><div><span className="kicker">CHECK</span><h2>Bus check</h2></div><button className="icon-button" aria-label="Refresh bus check" onClick={() => setMaintenanceVersion(value => value + 1)} disabled={maintenanceLoading}><Icon name="refresh" size={18} /></button></div>
            {active ? <>
              <div className="care-status">
                <div><span><Icon name="bus" size={14} /> BUS</span><strong>{manifest?.vehicle.plateNumber ?? activeMaintenance?.plateNumber ?? active.vehicleId.slice(0, 8)}</strong><small>{activeMaintenance?.odometerKm != null ? `${activeMaintenance.odometerKm.toLocaleString("en-KE")} km` : "No km"}</small></div>
                <div><span><Icon name="wrench" size={14} /> SERVICE</span><strong>{activeMaintenance?.serviceDueAt ? new Date(activeMaintenance.serviceDueAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" }) : activeMaintenance?.serviceDueKm != null ? `${activeMaintenance.serviceDueKm.toLocaleString("en-KE")} km` : "Not set"}</strong><small>{activeMaintenance?.lastServiceAt ? `Last ${new Date(activeMaintenance.lastServiceAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}` : "No record"}</small></div>
                <div className={activeOpenDefects.length > 0 ? "has-defects" : ""}><span><Icon name="warn" size={14} /> DEFECTS</span><strong>{activeOpenDefects.length}</strong><small>{activeOpenDefects.length > 0 ? "Manager told" : "None"}</small></div>
              </div>
              {activeOpenDefects.length > 0 && <ul className="care-defect-list">{activeOpenDefects.slice(0, 3).map(defect => <li key={defect.id}><span className={`severity ${defect.severity.toLowerCase()}`}>{defect.severity}</span><p>{defect.description}</p></li>)}</ul>}
              <form className="check-form" onSubmit={event => void submitVehicleCheck(event)}>
                <p className="check-hint">Tap anything that is NOT OK.</p>
                <ul className="check-list">{CHECK_ITEMS.map(item => {
                  const ok = checkFlags[item.key] !== false;
                  return <li key={item.key} className={ok ? "ok" : "fail"}>
                    <button type="button" className="check-tile" aria-pressed={!ok} onClick={() => setCheckFlags(current => ({ ...current, [item.key]: !ok }))}>
                      <Icon name={item.icon} size={28} />
                      <span>{item.short}</span>
                      <b>{ok ? "OK" : "DEFECT"}</b>
                    </button>
                    {!ok && <input className="check-note" value={checkNotes[item.key] ?? ""} onChange={event => setCheckNotes(current => ({ ...current, [item.key]: event.target.value }))} placeholder="What is wrong?" />}
                  </li>;
                })}</ul>
                <div className="sell-row">
                  <label className="big-field"><span>KM</span><input inputMode="numeric" value={checkOdometer} onChange={event => setCheckOdometer(event.target.value)} placeholder={activeMaintenance?.odometerKm != null ? String(activeMaintenance.odometerKm) : "125400"} /></label>
                  <div className="severity-pick"><span>HOW BAD</span><div>{(["LOW", "MEDIUM", "HIGH", "CRITICAL"] as CheckSeverity[]).map(level => <button type="button" key={level} className={`sev-chip ${level.toLowerCase()} ${checkSeverity === level ? "on" : ""}`} onClick={() => setCheckSeverity(level)}>{level}</button>)}</div></div>
                </div>
                <label className="big-field"><span>MESSAGE · OPTIONAL</span><textarea rows={2} value={checkDefects} onChange={event => setCheckDefects(event.target.value)} placeholder="Say what is wrong" /></label>
                <div className={`check-summary ${failedCheckCount > 0 ? "warn" : ""}`}>{failedCheckCount > 0 ? `${failedCheckCount} DEFECT${failedCheckCount === 1 ? "" : "S"} · MANAGER WILL SEE` : "ALL OK"}</div>
                <button className="primary big-action" type="submit" disabled={checkBusy}><Icon name="shield" size={20} /><span>{checkBusy ? "WAIT…" : "SAVE CHECK"}</span></button>
                {checkError && <div className="error-box" role="alert">{checkError}</div>}
                {checkNotice && <p className="sell-notice" role="status">{checkNotice}</p>}
              </form>
              {(activeChecks.length > 0 || activeServices.length > 0) && <div className="care-history">
                {activeChecks.length > 0 && <div><span className="kicker">CHECKS</span><ul>{activeChecks.map(check => <li key={check.id}><strong>{new Date(check.createdAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}</strong><span>{check.reporterName} · {check.items.filter(item => !item.ok).length > 0 ? `${check.items.filter(item => !item.ok).length} FAILED` : "ALL OK"}</span></li>)}</ul></div>}
                {activeServices.length > 0 && <div><span className="kicker">SERVICE</span><ul>{activeServices.map(record => <li key={record.id}><strong>{record.type.replace("_", " ")}</strong><span>{new Date(record.servicedAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })} · {record.description}</span></li>)}</ul></div>}
              </div>}
            </> : <div className="empty">Pick a trip first.</div>}
          </section>
          </div>
          <div id="manifest">
          <section className="driver-panel manifest-panel">
            <div className="section-head"><div><span className="kicker">BOARD</span><h2>Passengers</h2></div><button className="icon-button" aria-label="Refresh passengers" onClick={() => setManifestVersion(value => value + 1)} disabled={manifestLoading || !active}><Icon name="refresh" size={18} /></button></div>
            {manifestError && <div className="error-box" role="alert">{manifestError}</div>}
            {manifest ? <>
              <p className="manifest-summary">{manifest.passengers.length} PEOPLE · {manifest.summary.totalBoardedSeats}/{manifest.summary.totalSeatsBooked} IN · {manifest.vehicle.plateNumber}</p>
              {pickupBoard.length > 0 && <div className="pickup-board" aria-label="Pickup points for this trip">
                <div className="pickup-head"><span className="kicker">PICK UP</span>{nextPickup ? <strong>{manifest.status === "IN_TRANSIT" ? "LEFT" : "NEXT"}: {nextPickup.name} · {nextPickup.waitingSeats}</strong> : <strong>ALL IN</strong>}</div>
                <ol className="pickup-list">{pickupBoard.map(group => <li key={group.id} className={nextPickup?.id === group.id ? "next" : ""}><span className="pickup-sequence">{group.sequence ?? "•"}</span><div><strong>{group.name}</strong><small>{group.bookings} booking{group.bookings === 1 ? "" : "s"} · {group.boardedSeats}/{group.seats} seats boarded</small></div>{group.waitingSeats > 0 ? <span className="pickup-waiting">{group.waitingSeats} to collect</span> : <span className="pickup-ready">All boarded</span>}</li>)}</ol>
              </div>}
              {manifest.passengers.length ? <ul className="manifest-list">{pickupBoard.map(group => [
                <li className="manifest-stage" key={group.id}><div><strong>{group.name}</strong><small>{group.sequence !== null ? `Stage ${group.sequence} · ` : ""}{group.waitingSeats > 0 ? `${group.waitingSeats} seat${group.waitingSeats === 1 ? "" : "s"} still to board` : "All boarded here"}</small></div></li>,
                ...group.passengers.map(passenger => <li key={passenger.bookingReference} className={passenger.boardingStatus === "BOARDED" ? "boarded" : ""}><div><strong>{passenger.passengerName}</strong><small>{passenger.seatNumbers.length ? `Seat${passenger.seatNumbers.length > 1 ? "s" : ""} ${passenger.seatNumbers.join(", ")}` : `${passenger.seats} seat${passenger.seats === 1 ? "" : "s"}`} · {passenger.fromStage} → {passenger.toStage}</small></div><span className={`manifest-state ${passenger.boardingStatus.toLowerCase()}`}>{passenger.boardingStatus.replace("_", " ")}</span></li>)
              ])}</ul> : <div className="empty">{manifestLoading ? "Loading passengers…" : "No confirmed passengers yet."}</div>}
              <form className="manifest-verify" id="board" onSubmit={event => void verifyBoarding(event)}>
                <span className="kicker">BOARD</span>
                <p className="manifest-hint">Type the passenger code.</p>
                <label className="big-field"><span>CODE</span><input value={boardingCode} onChange={event => setBoardingCode(event.target.value)} placeholder="matatu1.…" autoComplete="off" required /></label>
                <label className="big-field"><span>SEATS · OPTIONAL</span><input value={boardingSeats} onChange={event => setBoardingSeats(event.target.value)} placeholder="3, 4" autoComplete="off" /></label>
                <button className="primary big-action" type="submit" disabled={boardingBusy || !boardingCode.trim()}><Icon name="door" size={20} /><span>{boardingBusy ? "WAIT…" : "BOARD"}</span></button>
                {boardingError && <div className="error-box" role="alert">{boardingError}</div>}
                {boardingResult && <p className="manifest-result" role="status"><strong>{boardingResult.alreadyBoarded ? "ALREADY IN" : "IN"}</strong> · {boardingResult.passengerName} · {boardingResult.seatNumbers.join(", ")}</p>}
              </form>
            </> : !manifestError && <div className="empty">{manifestLoading ? "Loading passenger manifest…" : "Select an assigned trip to see its passenger manifest."}</div>}
          </section>
          </div>
          <div id="map">
          {canDrive && <section className="driver-panel driver-map-panel">
            <Suspense fallback={<p role="status">Loading map…</p>}>
              <LiveLeafletMap
                title="Your bus"
                items={mapItems}
                saccoId={saccoId}
                apiBaseUrl={apiBaseUrl}
                token={sessionToken(SESSION_KEY) ?? ""}
                emptyMessage="Map starts when the trip starts."
                tileUrl={import.meta.env.VITE_MAP_TILE_URL}
                tileAttribution={import.meta.env.VITE_MAP_TILE_ATTRIBUTION}
              />
            </Suspense>
          </section>}
          </div>
          </Pages>
          {canDrive && <section className={page === "duty" || page === "map" ? "driver-location-panel" : "driver-location-panel page-hidden"} aria-label="GPS status">
            <span className="location-symbol" aria-hidden="true"><Icon name="pin" size={30} /></span>
            <div><span className="kicker">GPS</span><h2>{gps === "fresh" ? "LIVE" : gps === "error" ? "OFF" : "WAIT"}</h2><p>{gps === "fresh" ? "Passengers see this bus." : gps === "error" ? "Allow location. Keep app open." : "Starts when trip starts."}</p>{(queueBusy || queuedCount > 0 || queueNotice) && <p className="queue-status" role="status">{queueBusy ? "SENDING…" : queuedCount > 0 ? `${queuedCount} WAITING` : queueNotice}</p>}</div>
          </section>}
        </div>
        <aside className="driver-sidebar">
          <Pages active={page === "duty" ? "side-duty" : page}>
          <div id="side-duty">
          <section className="driver-panel roster-panel">
            <div className="section-head list-head"><div><span className="kicker">TRIPS</span><h2>{canDrive ? "My trips" : "Open trips"}</h2></div><span className="badge">{trips.length}</span></div>
            {trips.length ? <div className="trip-list">{trips.map(trip => <button className={`trip-row ${active?.id === trip.id ? "chosen" : ""}`} key={trip.id} onClick={() => setActive(trip)}><span className="time">{new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}</span><span><strong>{trip.status.replace("_", " ")}</strong><small>{new Date(trip.scheduledAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}</small></span><span>›</span></button>)}</div> : <div className="empty">{loading ? "Loading…" : "No trips."}</div>}
          </section>
          </div>
          <div id="help">
          {canDrive && <section className="driver-panel ratings-panel">
            <div className="section-head list-head"><div><span className="kicker">RATINGS</span><h2>Stars</h2></div><button className="icon-button" aria-label="Refresh ratings" onClick={() => setRatingsVersion(value => value + 1)} disabled={ratingsLoading}><Icon name="refresh" size={18} /></button></div>
            {ratings ? ratings.overall.count ? <>
              <div className="rating-score"><strong>{ratings.overall.average.toFixed(2)}</strong><span className="rating-stars" aria-label={`${ratings.overall.average.toFixed(1)} out of 5 stars`}>{"★".repeat(Math.round(ratings.overall.average))}{"☆".repeat(5 - Math.round(ratings.overall.average))}</span><small>{ratings.overall.count} rating{ratings.overall.count === 1 ? "" : "s"} from passengers</small></div>
              <ul className="rating-distribution">{[...ratings.overall.distribution].reverse().map(row => { const max = Math.max(...ratings.overall.distribution.map(d => d.count), 1); return <li key={row.stars}><span className="rating-star-label">{row.stars}★</span><span className="rating-bar"><i style={{ width: `${(row.count / max) * 100}%` }} /></span><span className="rating-count">{row.count}</span></li>; })}</ul>
              <ul className="rating-list">{ratings.items.map(item => <li key={item.id}><div className="rating-item-head"><span className="rating-stars" aria-label={`${item.stars} out of 5 stars`}>{"★".repeat(item.stars)}{"☆".repeat(5 - item.stars)}</span><small>{item.routeName ?? "Trip"} · {new Date(item.createdAt).toLocaleDateString("en-KE", { day: "2-digit", month: "short" })}</small></div>{item.comment ? <p>{item.comment}</p> : <p className="muted">No written feedback.</p>}</li>)}</ul>
            </> : <div className="empty">No stars yet.</div> : <div className="empty">{ratingsLoading ? "Loading…" : "No stars yet."}</div>}
          </section>}
          <p className="safety"><Icon name="warn" size={16} /> {isDriver || isRelief ? "GPS needs app open. No phone while moving." : isConductor ? "Sell while stopped. No phone while moving." : isTurnboy ? "Doors and manifest first. No phone while moving." : "Check door and bus. No phone while moving."}</p>
          <section className="support-panel" aria-labelledby="support-title">
            <div className="support-heading"><span className="kicker">SETTINGS</span><h2 id="support-title">Help</h2></div>
            <InstallApp appName="Matatu OS Crew" compact className="support-install" />
            <div className="support-settings"><label htmlFor="depth-mode">Look</label><select id="depth-mode" value={depthMode} onChange={event => setDepthMode(event.currentTarget.value === "enhanced" ? "enhanced" : "standard")}><option value="standard">Normal</option><option value="enhanced">3D</option></select><p>3D adds depth. Motion is reduced automatically.</p></div>
            <div className="help-list">
              {helpEntries.map(entry => <details key={entry.question}><summary>{entry.question}</summary><p>{entry.answer}</p></details>)}
            </div>
          </section>
          </div>
          </Pages>
        </aside>
      </section>
    </main>
  </div>;
}
export default App;
