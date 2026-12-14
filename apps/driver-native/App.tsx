import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Modal,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from "react-native";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import * as SecureStore from "expo-secure-store";
import { ApiClientError, MatatuApiClient } from "@matatu/api-client";
import type {
  BoardingVerification,
  IncidentReportSummary,
  RatingsResponse,
  TripManifest,
  TripSummary,
  UserSummary
} from "@matatu/shared-types";
import {
  clearDuty,
  countQueued,
  enqueueBreadcrumb,
  flushQueue,
  loadDuty,
  saveDuty,
  type DutyContext
} from "./offlineQueue";

const LOCATION_TASK_NAME = "matatu-background-location";
const SESSION_TOKEN_KEY = "matatu-driver-session-token";

// 10.0.2.2 is the Android emulator alias for the host loopback address.
// On a physical handset set EXPO_PUBLIC_API_URL to your machine's LAN IP.
const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? "http://10.0.2.2:8080";
const api = new MatatuApiClient({ baseUrl: apiUrl });

function errorMessage(cause: unknown, fallback: string) {
  if (cause instanceof ApiClientError) return cause.message;
  if (cause instanceof Error) return cause.message;
  return fallback;
}

// The OS may run this task headlessly, in a fresh JS context with no in-memory
// state. The duty and unsent points are therefore read from persistent storage.
async function flushBreadcrumbs(duty: DutyContext) {
  return flushQueue(duty.tripId, async items => {
    const token = await SecureStore.getItemAsync(SESSION_TOKEN_KEY);
    if (!token) throw new Error("No driver session is stored on this device.");
    api.setToken(token);
    await api.reportLocationBatch(duty.saccoId, duty.tripId, items);
  });
}

TaskManager.defineTask(LOCATION_TASK_NAME, async ({ data, error }) => {
  if (error) {
    console.warn("[BackgroundGPS] task error:", error.message);
    return;
  }
  const payload = data as { locations?: Location.LocationObject[] } | undefined;
  const latest = payload?.locations?.[0];
  if (!latest) return;
  const duty = await loadDuty();
  if (!duty) return;

  await enqueueBreadcrumb(duty.tripId, {
    clientEventId: `${latest.timestamp}-${Math.random().toString(36).slice(2, 10)}`,
    latitude: latest.coords.latitude,
    longitude: latest.coords.longitude,
    ...(latest.coords.accuracy == null ? {} : { accuracyM: latest.coords.accuracy }),
    recordedAt: new Date(latest.timestamp).toISOString()
  });

  await flushBreadcrumbs(duty).catch(() => undefined);
});

export default function App() {
  const [user, setUser] = useState<UserSummary | null>(null);
  const [phone, setPhone] = useState("+254700000003");
  const [password, setPassword] = useState("");
  const [saccoId, setSaccoId] = useState("");
  const [trips, setTrips] = useState<TripSummary[]>([]);
  const [activeTrip, setActiveTrip] = useState<TripSummary | null>(null);
  const [isTracking, setIsTracking] = useState(false);
  const [queuedPoints, setQueuedPoints] = useState(0);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Tabs: 'trips' | 'manifest' | 'ratings' | 'incident'
  const [activeTab, setActiveTab] = useState<"trips" | "manifest" | "ratings" | "incident">("trips");

  // Manifest & Boarding
  const [manifest, setManifest] = useState<TripManifest | null>(null);
  const [loadingManifest, setLoadingManifest] = useState(false);
  const [boardingCode, setBoardingCode] = useState("");
  const [boardingBusy, setBoardingBusy] = useState(false);
  const [boardingNotice, setBoardingNotice] = useState<string | null>(null);

  // Driver Ratings
  const [ratings, setRatings] = useState<RatingsResponse | null>(null);
  const [loadingRatings, setLoadingRatings] = useState(false);

  // Incident Reporting
  const [incidentCategory, setIncidentCategory] = useState("BREAKDOWN");
  const [incidentSeverity, setIncidentSeverity] = useState("MEDIUM");
  const [incidentDesc, setIncidentDesc] = useState("");
  const [incidentBusy, setIncidentBusy] = useState(false);
  const [incidentNotice, setIncidentNotice] = useState<string | null>(null);

  // Restore a previous session and re-sync the OS task state on cold start.
  useEffect(() => {
    let mounted = true;
    void TaskManager.isTaskRegisteredAsync(LOCATION_TASK_NAME)
      .then(registered => {
        if (mounted) setIsTracking(registered);
      })
      .catch(() => undefined);

    void SecureStore.getItemAsync(SESSION_TOKEN_KEY)
      .then(storedToken => {
        if (!mounted || !storedToken) return;
        api.setToken(storedToken);
        return api.me()
          .then(profile => {
            if (!mounted) return;
            if (profile.role !== "DRIVER") {
              setStatusMsg("Use a driver account to access this app.");
              api.setToken(undefined);
              return;
            }
            setUser(profile);
            const id = profile.memberships.find(m => m.status === "ACTIVE")?.saccoId ?? "";
            setSaccoId(id);
            if (id) {
              void loadTrips(id);
              void loadRatings(id);
            }
          })
          .catch(() => {
            // Expired or invalid stored token — clear it so the login screen shows.
            api.setToken(undefined);
            return SecureStore.deleteItemAsync(SESSION_TOKEN_KEY);
          });
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", state => {
      if (state !== "active") return;
      void (async () => {
        const duty = await loadDuty();
        if (!duty) {
          setQueuedPoints(0);
          return;
        }
        try {
          setQueuedPoints((await flushBreadcrumbs(duty)).remaining);
        } catch {
          setQueuedPoints(await countQueued(duty.tripId));
        }
      })();
    });
    return () => subscription.remove();
  }, []);

  async function loadTrips(id: string) {
    try {
      const result = await api.trips(id);
      setTrips(result);
      const current = result.find(t => t.status === "IN_TRANSIT") ?? result.find(t => t.status === "BOARDING") ?? result[0] ?? null;
      setActiveTrip(current);
      if (current) {
        void loadManifest(id, current.id);
      }
      await reconcileDuty(result);
    } catch (cause) {
      setStatusMsg(errorMessage(cause, "Unable to load assigned trips"));
    }
  }

  // A duty survives app restarts. Resume reporting for a trip that is still
  // running, or send and discard what is left once the trip has ended.
  async function reconcileDuty(assigned: TripSummary[]) {
    const duty = await loadDuty();
    if (!duty) return;
    const running = assigned.some(trip => trip.id === duty.tripId && trip.status === "IN_TRANSIT");
    if (!running) {
      const flushed = await flushBreadcrumbs(duty).catch(() => null);
      if (flushed?.remaining === 0) {
        await clearDuty();
        setQueuedPoints(0);
      } else {
        setQueuedPoints(flushed?.remaining ?? await countQueued(duty.tripId));
        setStatusMsg("Trip ended, but unsent GPS points remain queued. Reconnect and reopen the app to retry.");
      }
      setIsTracking(false);
      return;
    }
    const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => false);
    const permission = await Location.getBackgroundPermissionsAsync().catch(() => null);
    if (!started && permission?.status === "granted") await startLocationUpdates(duty);
    setIsTracking(true);
    try {
      setQueuedPoints((await flushBreadcrumbs(duty)).remaining);
    } catch {
      setQueuedPoints(await countQueued(duty.tripId));
    }
  }

  async function loadManifest(sid: string, tid: string) {
    setLoadingManifest(true);
    try {
      const data = await api.tripManifest(sid, tid);
      setManifest(data);
    } catch {
      setManifest(null);
    } finally {
      setLoadingManifest(false);
    }
  }

  async function loadRatings(sid: string) {
    setLoadingRatings(true);
    try {
      const data = await api.myDriverRatings(sid);
      setRatings(data);
    } catch {
      setRatings(null);
    } finally {
      setLoadingRatings(false);
    }
  }

  async function login() {
    setLoading(true);
    setStatusMsg(null);
    try {
      const result = await api.login(phone, password);
      if (result.user.role !== "DRIVER") throw new Error("Use a driver account to access this app.");
      api.setToken(result.accessToken);
      await SecureStore.setItemAsync(SESSION_TOKEN_KEY, result.accessToken);
      const profile = await api.me();
      const id = profile.memberships.find(m => m.status === "ACTIVE")?.saccoId ?? "";
      if (!id) throw new Error("No active SACCO membership is assigned to this driver.");
      setUser(profile);
      setSaccoId(id);
      await loadTrips(id);
      await loadRatings(id);
    } catch (cause) {
      api.setToken(undefined);
      try {
        await SecureStore.deleteItemAsync(SESSION_TOKEN_KEY);
      } catch (cleanupError) {
        setStatusMsg(`${errorMessage(cause, "Unable to sign in")}. Saved session cleanup also failed: ${errorMessage(cleanupError, "unknown storage error")}`);
        return;
      }
      setStatusMsg(errorMessage(cause, "Unable to sign in"));
    } finally {
      setLoading(false);
    }
  }

  async function startLocationUpdates(duty: DutyContext) {
    await saveDuty(duty);
    await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
      accuracy: Location.Accuracy.High,
      timeInterval: 15_000,
      distanceInterval: 25,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: "Matatu OS · Trip in progress",
        notificationBody: "Reporting GPS to your SACCO dispatcher.",
        notificationColor: "#10b981"
      }
    });
  }

  async function startTracking(tripId: string) {
    const foreground = await Location.requestForegroundPermissionsAsync();
    if (foreground.status !== "granted") {
      setStatusMsg("Location permission is required to start a trip.");
      return false;
    }

    const background = await Location.requestBackgroundPermissionsAsync();
    if (background.status !== "granted") {
      setStatusMsg("Background location was denied. Tracking will pause when the screen locks.");
      return false;
    }

    const duty: DutyContext = { saccoId, tripId };
    await startLocationUpdates(duty);
    setIsTracking(true);
    try {
      setQueuedPoints((await flushBreadcrumbs(duty)).remaining);
    } catch {
      setQueuedPoints(await countQueued(tripId));
    }
    return true;
  }

  async function stopTracking() {
    try {
      const registered = await TaskManager.isTaskRegisteredAsync(LOCATION_TASK_NAME);
      if (registered) await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME);
    } catch (cause) {
      console.warn("[BackgroundGPS] could not stop updates:", errorMessage(cause, "unknown"));
    }
    const duty = await loadDuty();
    if (duty) {
      const flushed = await flushBreadcrumbs(duty).catch(() => null);
      if (flushed?.remaining === 0) {
        await clearDuty();
        setQueuedPoints(0);
      } else {
        setQueuedPoints(flushed?.remaining ?? await countQueued(duty.tripId));
        setStatusMsg("GPS tracking stopped, but unsent points remain queued for retry.");
        setIsTracking(false);
        return;
      }
    }
    setIsTracking(false);
    setQueuedPoints(0);
  }

  async function changeStatus(trip: TripSummary, next: "BOARDING" | "IN_TRANSIT" | "COMPLETED") {
    setLoading(true);
    setStatusMsg(null);
    try {
      if (next === "COMPLETED") {
        const duty = await loadDuty();
        if (duty && duty.tripId === trip.id) {
          const flushed = await flushBreadcrumbs(duty);
          if (flushed.remaining > 0) {
            setStatusMsg(`${flushed.remaining} queued GPS point${flushed.remaining === 1 ? "" : "s"} could not be uploaded. Reconnect and retry completion.`);
            setLoading(false);
            return;
          }
        }
      }
      const updated = await api.updateTripStatus(saccoId, trip.id, next);
      setTrips(list => list.map(item => item.id === updated.id ? updated : item));
      setActiveTrip(updated);
      if (next === "IN_TRANSIT") await startTracking(updated.id);
      if (next === "COMPLETED") await stopTracking();
      await loadManifest(saccoId, updated.id);
    } catch (cause) {
      setStatusMsg(errorMessage(cause, "Trip update failed"));
    } finally {
      setLoading(false);
    }
  }

  async function verifyBoardingCode() {
    if (!activeTrip || !saccoId || !boardingCode.trim()) return;
    setBoardingBusy(true);
    setBoardingNotice(null);
    try {
      const result: BoardingVerification = await api.verifyBoardingPass(saccoId, activeTrip.id, {
        token: boardingCode.trim()
      });
      setBoardingNotice(`✓ Verified: ${result.passengerName} (Seats: ${result.seatNumbers.join(", ")})`);
      setBoardingCode("");
      await loadManifest(saccoId, activeTrip.id);
    } catch (cause) {
      setBoardingNotice(`✕ ${errorMessage(cause, "Boarding verification failed")}`);
    } finally {
      setBoardingBusy(false);
    }
  }

  async function submitIncident() {
    if (!saccoId || !incidentDesc.trim()) {
      setIncidentNotice("Please enter an incident description.");
      return;
    }
    setIncidentBusy(true);
    setIncidentNotice(null);
    try {
      let coords: { latitude?: number; longitude?: number } = {};
      try {
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        coords = { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
      } catch {
        // Location optional for report
      }

      await api.reportIncident(saccoId, {
        ...(activeTrip?.id ? { tripId: activeTrip.id } : {}),
        ...(activeTrip?.vehicleId ? { vehicleId: activeTrip.vehicleId } : {}),
        category: incidentCategory,
        severity: incidentSeverity,
        description: incidentDesc.trim(),
        ...coords
      });
      setIncidentNotice("✓ Incident report submitted to SACCO management.");
      setIncidentDesc("");
    } catch (cause) {
      setIncidentNotice(`✕ ${errorMessage(cause, "Failed to submit incident report")}`);
    } finally {
      setIncidentBusy(false);
    }
  }

  async function signOut() {
    await stopTracking();
    await SecureStore.deleteItemAsync(SESSION_TOKEN_KEY);
    api.setToken(undefined);
    setUser(null);
    setTrips([]);
    setActiveTrip(null);
    setManifest(null);
    setRatings(null);
    setStatusMsg(null);
  }

  async function openDeviceSettings() {
    try {
      await Linking.openSettings();
    } catch (cause) {
      setStatusMsg(errorMessage(cause, "Unable to open device settings."));
    }
  }

  if (!user) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loginCard}>
          <Text style={styles.kicker}>MATATU OS · DRIVER MOBILE</Text>
          <Text style={styles.title}>Move people safely.</Text>
          <Text style={styles.muted}>Sign in to receive your duty assignments, manifest details, and report GPS position.</Text>

          <Text style={styles.label}>Phone Number</Text>
          <TextInput style={styles.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="+254 7xx xxx xxx" placeholderTextColor="#71717a" />

          <Text style={styles.label}>Password</Text>
          <TextInput style={styles.input} value={password} onChangeText={setPassword} secureTextEntry placeholder="Password" placeholderTextColor="#71717a" />

          {statusMsg ? <Text style={styles.error}>{statusMsg}</Text> : null}

          <TouchableOpacity style={styles.primaryButton} onPress={() => void login()} disabled={loading}>
            {loading ? <ActivityIndicator color="#09090b" /> : <Text style={styles.primaryButtonText}>Sign In</Text>}
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      {/* Top Header */}
      <View style={styles.header}>
        <View>
          <Text style={styles.kicker}>MATATU OS · DRIVER</Text>
          <Text style={styles.headerTitle}>{user.displayName}</Text>
        </View>
        <TouchableOpacity style={styles.ghostButton} onPress={() => void signOut()}>
          <Text style={styles.ghostButtonText}>Sign out</Text>
        </TouchableOpacity>
      </View>

      {/* GPS Status Pill */}
      <View style={isTracking ? styles.statusActive : styles.statusIdle}>
        <Text style={styles.statusText}>
          {isTracking ? "● Background GPS Active (Dispatcher Live)" : "○ GPS Standby"}
          {queuedPoints > 0 ? ` · ${queuedPoints} point${queuedPoints === 1 ? "" : "s"} saved offline` : ""}
        </Text>
      </View>

      {/* Navigation Tabs */}
      <View style={styles.tabBar}>
        <TouchableOpacity
          style={[styles.tabButton, activeTab === "trips" && styles.tabButtonActive]}
          onPress={() => setActiveTab("trips")}
        >
          <Text style={[styles.tabText, activeTab === "trips" && styles.tabTextActive]}>Trips ({trips.length})</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tabButton, activeTab === "manifest" && styles.tabButtonActive]}
          onPress={() => setActiveTab("manifest")}
        >
          <Text style={[styles.tabText, activeTab === "manifest" && styles.tabTextActive]}>
            Manifest ({manifest?.summary.totalBoardedSeats ?? 0}/{manifest?.summary.totalSeatsBooked ?? 0})
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tabButton, activeTab === "ratings" && styles.tabButtonActive]}
          onPress={() => setActiveTab("ratings")}
        >
          <Text style={[styles.tabText, activeTab === "ratings" && styles.tabTextActive]}>
            Ratings {ratings?.overall.average ? `★ ${ratings.overall.average.toFixed(1)}` : "★"}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tabButton, activeTab === "incident" && styles.tabButtonActive]}
          onPress={() => setActiveTab("incident")}
        >
          <Text style={[styles.tabText, activeTab === "incident" && styles.tabTextActive]}>Alerts</Text>
        </TouchableOpacity>
      </View>

      {statusMsg ? <Text style={styles.error}>{statusMsg}</Text> : null}

      <ScrollView contentContainerStyle={styles.scroll}>
        {/* TAB 1: TRIPS & DUTY */}
        {activeTab === "trips" && (
          <View style={styles.tabContent}>
            <Text style={styles.sectionTitle}>Assigned Trips</Text>
            {trips.length === 0 ? <Text style={styles.muted}>No trips are assigned to you today.</Text> : null}

            {trips.map(trip => {
              const isSelected = activeTrip?.id === trip.id;
              return (
                <TouchableOpacity
                  key={trip.id}
                  style={[styles.tripCard, isSelected && styles.tripCardSelected]}
                  onPress={() => {
                    setActiveTrip(trip);
                    void loadManifest(saccoId, trip.id);
                  }}
                >
                  <View style={styles.tripHeader}>
                    <Text style={styles.tripId}>Trip #{trip.id.slice(0, 8)}</Text>
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{trip.status.replace("_", " ")}</Text>
                    </View>
                  </View>

                  <Text style={styles.muted}>
                    Scheduled: {new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}
                  </Text>

                  <View style={styles.actionRow}>
                    {trip.status === "SCHEDULED" && (
                      <TouchableOpacity
                        style={[styles.actionButton, styles.actionGo]}
                        onPress={() => void changeStatus(trip, "BOARDING")}
                        disabled={loading}
                      >
                        <Text style={styles.actionButtonText}>Start Boarding</Text>
                      </TouchableOpacity>
                    )}
                    {trip.status === "BOARDING" && (
                      <TouchableOpacity
                        style={[styles.actionButton, styles.actionGo]}
                        onPress={() => void changeStatus(trip, "IN_TRANSIT")}
                        disabled={loading}
                      >
                        <Text style={styles.actionButtonText}>Depart (Start GPS)</Text>
                      </TouchableOpacity>
                    )}
                    {trip.status === "IN_TRANSIT" && (
                      <TouchableOpacity
                        style={[styles.actionButton, styles.actionStop]}
                        onPress={() => void changeStatus(trip, "COMPLETED")}
                        disabled={loading}
                      >
                        <Text style={styles.actionButtonText}>Complete Trip</Text>
                      </TouchableOpacity>
                    )}
                    {trip.status === "COMPLETED" && (
                      <Text style={styles.muted}>✓ Trip Completed</Text>
                    )}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        {/* TAB 2: MANIFEST & BOARDING VERIFICATION */}
        {activeTab === "manifest" && (
          <View style={styles.tabContent}>
            <Text style={styles.sectionTitle}>
              Manifest · {activeTrip ? `Trip #${activeTrip.id.slice(0, 8)}` : "Select a trip"}
            </Text>

            {/* Boarding Code Input */}
            <View style={styles.verifyCard}>
              <Text style={styles.subTitle}>Verify Boarding Pass</Text>
              <Text style={styles.muted}>Enter passenger HMAC code from SMS or ticket wallet:</Text>
              <TextInput
                style={styles.input}
                value={boardingCode}
                onChangeText={setBoardingCode}
                placeholder="MAT-XXXX-XXXX or HMAC token"
                placeholderTextColor="#71717a"
                autoCapitalize="characters"
              />
              {boardingNotice ? <Text style={styles.noticeText}>{boardingNotice}</Text> : null}
              <TouchableOpacity
                style={[styles.actionButton, styles.actionGo, { marginVertical: 8 }]}
                onPress={() => void verifyBoardingCode()}
                disabled={boardingBusy || !boardingCode.trim()}
              >
                {boardingBusy ? <ActivityIndicator color="#09090b" /> : <Text style={styles.actionButtonText}>Confirm Boarding</Text>}
              </TouchableOpacity>
            </View>

            {loadingManifest && <ActivityIndicator color="#10b981" style={{ marginVertical: 12 }} />}

            {manifest && (
              <View style={{ gap: 8 }}>
                <View style={styles.manifestSummary}>
                  <Text style={styles.summaryItem}>Booked: {manifest.summary.totalSeatsBooked}</Text>
                  <Text style={styles.summaryItem}>Boarded: {manifest.summary.totalBoardedSeats}</Text>
                  <Text style={styles.summaryItem}>Capacity: {manifest.summary.capacity}</Text>
                </View>

                {manifest.passengers.length === 0 ? (
                  <Text style={styles.muted}>No passengers booked on this trip yet.</Text>
                ) : (
                  manifest.passengers.map((p, idx) => (
                    <View key={idx} style={styles.passengerCard}>
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                        <Text style={styles.passengerName}>{p.passengerName}</Text>
                        <View style={[styles.badge, p.boardingStatus === "BOARDED" ? styles.badgeSuccess : styles.badgePending]}>
                          <Text style={styles.badgeText}>{p.boardingStatus}</Text>
                        </View>
                      </View>
                      <Text style={styles.muted}>Seats: {p.seatNumbers.join(", ") || p.seats} | Phone: {p.passengerPhone}</Text>
                      <Text style={styles.muted}>{p.fromStage} → {p.toStage} ({p.bookingReference})</Text>
                    </View>
                  ))
                )}
              </View>
            )}
          </View>
        )}

        {/* TAB 3: RATINGS & REVIEWS */}
        {activeTab === "ratings" && (
          <View style={styles.tabContent}>
            <Text style={styles.sectionTitle}>Your Service Ratings</Text>

            {loadingRatings && <ActivityIndicator color="#10b981" />}

            {ratings ? (
              <View style={{ gap: 12 }}>
                <View style={styles.ratingHero}>
                  <Text style={styles.ratingBigNumber}>{ratings.overall.average ? ratings.overall.average.toFixed(2) : "5.0"}</Text>
                  <Text style={styles.muted}>Average rating across {ratings.overall.count} verified rides</Text>
                </View>

                <Text style={styles.subTitle}>Recent Passenger Feedback</Text>
                {ratings.items.length === 0 ? (
                  <Text style={styles.muted}>No written reviews received yet.</Text>
                ) : (
                  ratings.items.map(r => (
                    <View key={r.id} style={styles.feedbackCard}>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text style={styles.stars}>{"★".repeat(r.stars)}{"☆".repeat(5 - r.stars)}</Text>
                        <Text style={styles.muted}>{new Date(r.createdAt).toLocaleDateString("en-KE")}</Text>
                      </View>
                      {r.comment ? <Text style={styles.comment}>"{r.comment}"</Text> : <Text style={styles.muted}>Rating without comment</Text>}
                      <Text style={styles.muted}>Passenger: {r.passengerName} {r.routeName ? `· ${r.routeName}` : ""}</Text>
                    </View>
                  ))
                )}
              </View>
            ) : (
              <Text style={styles.muted}>No rating history available for this SACCO.</Text>
            )}
          </View>
        )}

        {/* TAB 4: INCIDENT REPORTING */}
        {activeTab === "incident" && (
          <View style={styles.tabContent}>
            <Text style={styles.sectionTitle}>Report Road Incident</Text>
            <Text style={styles.muted}>Alert the SACCO dispatcher immediately of delays or road issues:</Text>

            <View style={styles.incidentCard}>
              <Text style={styles.label}>Category</Text>
              <View style={styles.categoryRow}>
                {["BREAKDOWN", "ACCIDENT", "POLICE_STOPPAGE", "PASSENGER_DISPUTE"].map(cat => (
                  <TouchableOpacity
                    key={cat}
                    style={[styles.categoryPill, incidentCategory === cat && styles.categoryPillActive]}
                    onPress={() => setIncidentCategory(cat)}
                  >
                    <Text style={[styles.categoryText, incidentCategory === cat && styles.categoryTextActive]}>
                      {cat.replace("_", " ")}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              <Text style={styles.label}>Severity</Text>
              <View style={styles.categoryRow}>
                {["LOW", "MEDIUM", "HIGH", "CRITICAL"].map(sev => (
                  <TouchableOpacity
                    key={sev}
                    style={[styles.categoryPill, incidentSeverity === sev && styles.categoryPillActive]}
                    onPress={() => setIncidentSeverity(sev)}
                  >
                    <Text style={[styles.categoryText, incidentSeverity === sev && styles.categoryTextActive]}>{sev}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <Text style={styles.label}>Description</Text>
              <TextInput
                style={[styles.input, { minHeight: 80 }]}
                value={incidentDesc}
                onChangeText={setIncidentDesc}
                placeholder="Describe current status, location or assistance needed..."
                placeholderTextColor="#71717a"
                multiline
              />

              {incidentNotice ? <Text style={styles.noticeText}>{incidentNotice}</Text> : null}

              <TouchableOpacity
                style={[styles.actionButton, styles.actionStop, { marginVertical: 12 }]}
                onPress={() => void submitIncident()}
                disabled={incidentBusy || !incidentDesc.trim()}
              >
                {incidentBusy ? <ActivityIndicator color="#fafafa" /> : <Text style={styles.actionButtonText}>Submit Incident Alert</Text>}
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Support & Settings Panel */}
        <View style={styles.supportCard}>
          <Text style={styles.sectionTitle}>Settings & Diagnostics</Text>
          <Text style={styles.muted}>
            Background location is needed to keep the dispatcher updated when your screen is locked.
            If GPS is not updating, ensure high accuracy permissions and network access are granted.
          </Text>
          <TouchableOpacity style={styles.settingsButton} onPress={() => void openDeviceSettings()}>
            <Text style={styles.ghostButtonText}>Open Device App Settings</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#09090b" },
  scroll: { padding: 16, gap: 14 },
  loginCard: { padding: 24, gap: 10, justifyContent: "center", flex: 1 },
  kicker: { color: "#a1a1aa", fontSize: 11, fontWeight: "700", letterSpacing: 1.5 },
  title: { color: "#fafafa", fontSize: 24, fontWeight: "700" },
  subTitle: { color: "#fafafa", fontSize: 16, fontWeight: "700", marginBottom: 4 },
  headerTitle: { color: "#fafafa", fontSize: 20, fontWeight: "700" },
  muted: { color: "#a1a1aa", fontSize: 13 },
  label: { color: "#e4e4e7", fontSize: 12, fontWeight: "600", marginVertical: 8 },
  input: { backgroundColor: "#18181b", color: "#fafafa", padding: 12, borderRadius: 8, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", fontSize: 15 },
  error: { color: "#f87171", fontSize: 13, marginHorizontal: 16 },
  primaryButton: { backgroundColor: "#fafafa", padding: 14, borderRadius: 8, alignItems: "center", marginVertical: 16 },
  primaryButtonText: { color: "#09090b", fontWeight: "700", fontSize: 16 },
  header: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 16, paddingVertical: 8 },
  ghostButton: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a" },
  ghostButtonText: { color: "#e4e4e7", fontSize: 12 },
  statusActive: { backgroundColor: "rgba(16, 185, 129, 0.12)", borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#10b981", padding: 10, borderRadius: 8, marginHorizontal: 16, marginVertical: 8 },
  statusIdle: { backgroundColor: "#18181b", borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", padding: 10, borderRadius: 8, marginHorizontal: 16, marginVertical: 8 },
  statusText: { color: "#e4e4e7", fontSize: 13, fontWeight: "600", textAlign: "center" },
  tabBar: { flexDirection: "row", marginHorizontal: 16, marginVertical: 10, backgroundColor: "#18181b", borderRadius: 8, padding: 4, gap: 4 },
  tabButton: { flex: 1, paddingVertical: 8, alignItems: "center", borderRadius: 6 },
  tabButtonActive: { backgroundColor: "#27272a" },
  tabText: { color: "#a1a1aa", fontSize: 12, fontWeight: "600" },
  tabTextActive: { color: "#fafafa" },
  tabContent: { gap: 10 },
  sectionTitle: { color: "#fafafa", fontSize: 18, fontWeight: "700" },
  tripCard: { backgroundColor: "#18181b", padding: 16, borderRadius: 10, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", gap: 6 },
  tripCardSelected: { borderColor: "#10b981" },
  tripHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  tripId: { color: "#fafafa", fontWeight: "700", fontSize: 15 },
  badge: { backgroundColor: "#27272a", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  badgeSuccess: { backgroundColor: "rgba(16, 185, 129, 0.2)" },
  badgePending: { backgroundColor: "rgba(245, 158, 11, 0.2)" },
  badgeText: { color: "#10b981", fontSize: 11, fontWeight: "700" },
  actionRow: { marginVertical: 8 },
  actionButton: { backgroundColor: "#27272a", padding: 12, borderRadius: 6, alignItems: "center" },
  actionGo: { backgroundColor: "#10b981" },
  actionStop: { backgroundColor: "#dc2626" },
  actionButtonText: { color: "#fafafa", fontWeight: "700", fontSize: 14 },
  verifyCard: { backgroundColor: "#18181b", padding: 14, borderRadius: 10, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", gap: 8 },
  noticeText: { color: "#10b981", fontSize: 13, fontWeight: "600" },
  manifestSummary: { flexDirection: "row", justifyContent: "space-around", backgroundColor: "#18181b", padding: 10, borderRadius: 8 },
  summaryItem: { color: "#fafafa", fontSize: 13, fontWeight: "600" },
  passengerCard: { backgroundColor: "#18181b", padding: 12, borderRadius: 8, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", gap: 4 },
  passengerName: { color: "#fafafa", fontWeight: "700", fontSize: 14 },
  ratingHero: { backgroundColor: "#18181b", padding: 20, borderRadius: 10, alignItems: "center", gap: 6 },
  ratingBigNumber: { color: "#eab308", fontSize: 36, fontWeight: "800" },
  feedbackCard: { backgroundColor: "#18181b", padding: 12, borderRadius: 8, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", gap: 4 },
  stars: { color: "#eab308", fontSize: 14 },
  comment: { color: "#fafafa", fontStyle: "italic", fontSize: 14 },
  incidentCard: { backgroundColor: "#18181b", padding: 14, borderRadius: 10, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a", gap: 8 },
  categoryRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  categoryPill: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#27272a" },
  categoryPillActive: { borderColor: "#10b981", backgroundColor: "rgba(16, 185, 129, 0.15)" },
  categoryText: { color: "#a1a1aa", fontSize: 11, fontWeight: "600" },
  categoryTextActive: { color: "#10b981" },
  supportCard: { backgroundColor: "#18181b", padding: 16, borderRadius: 12, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#3f3f46", gap: 8, marginVertical: 12 },
  settingsButton: { alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#52525b" }
});
