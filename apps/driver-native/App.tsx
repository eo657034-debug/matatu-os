import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Linking,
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
import type { TripSummary, UserSummary } from "@matatu/shared-types";

const LOCATION_TASK_NAME = "matatu-background-location";
const SESSION_TOKEN_KEY = "matatu-driver-session-token";

// 10.0.2.2 is the Android emulator alias for the host loopback address.
// On a physical handset set EXPO_PUBLIC_API_URL to your machine's LAN IP.
const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? "http://10.0.2.2:8080";
const api = new MatatuApiClient({ baseUrl: apiUrl });

type DutyContext = { saccoId: string; tripId: string };

// The background task is executed by the OS in a separate JS context, so the active
// duty must be stashed in non-reactive module state rather than React state.
let activeDuty: DutyContext | null = null;
const pendingBreadcrumbs: Array<Parameters<MatatuApiClient["reportLocation"]>[2]> = [];

function errorMessage(cause: unknown, fallback: string) {
  if (cause instanceof ApiClientError) return cause.message;
  if (cause instanceof Error) return cause.message;
  return fallback;
}

async function flushBreadcrumbs() {
  if (!activeDuty || pendingBreadcrumbs.length === 0) return;
  const batch = pendingBreadcrumbs.splice(0, pendingBreadcrumbs.length);
  const { saccoId, tripId } = activeDuty;
  try {
    await api.reportLocationBatch(saccoId, tripId, batch);
  } catch {
    // Re-queue in order so no breadcrumb is lost while the vehicle is offline.
    pendingBreadcrumbs.unshift(...batch);
  }
}

TaskManager.defineTask(LOCATION_TASK_NAME, async ({ data, error }) => {
  if (error) {
    console.warn("[BackgroundGPS] task error:", error.message);
    return;
  }
  const payload = data as { locations?: Location.LocationObject[] } | undefined;
  const latest = payload?.locations?.[0];
  if (!latest || !activeDuty) return;

  pendingBreadcrumbs.push({
    clientEventId: `${latest.timestamp}-${Math.random().toString(36).slice(2, 10)}`,
    latitude: latest.coords.latitude,
    longitude: latest.coords.longitude,
    ...(latest.coords.accuracy == null ? {} : { accuracyM: latest.coords.accuracy }),
    recordedAt: new Date(latest.timestamp).toISOString()
  });

  await flushBreadcrumbs();
});

export default function App() {
  const [user, setUser] = useState<UserSummary | null>(null);
  const [phone, setPhone] = useState("+254700000003");
  const [password, setPassword] = useState("");
  const [saccoId, setSaccoId] = useState("");
  const [trips, setTrips] = useState<TripSummary[]>([]);
  const [isTracking, setIsTracking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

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
            if (id) return loadTrips(id);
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

  async function loadTrips(id: string) {
    try {
      const result = await api.trips(id);
      setTrips(result);
    } catch (cause) {
      setStatusMsg(errorMessage(cause, "Unable to load assigned trips"));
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
    } catch (cause) {
      setStatusMsg(errorMessage(cause, "Unable to sign in"));
    } finally {
      setLoading(false);
    }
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

    activeDuty = { saccoId, tripId };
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
    setIsTracking(true);
    return true;
  }

  async function stopTracking() {
    activeDuty = null;
    pendingBreadcrumbs.length = 0;
    try {
      const registered = await TaskManager.isTaskRegisteredAsync(LOCATION_TASK_NAME);
      if (registered) await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME);
    } catch (cause) {
      console.warn("[BackgroundGPS] could not stop updates:", errorMessage(cause, "unknown"));
    }
    setIsTracking(false);
  }

  async function changeStatus(trip: TripSummary, next: "BOARDING" | "IN_TRANSIT" | "COMPLETED") {
    setLoading(true);
    setStatusMsg(null);
    try {
      const updated = await api.updateTripStatus(saccoId, trip.id, next);
      setTrips(list => list.map(item => item.id === updated.id ? updated : item));
      if (next === "IN_TRANSIT") await startTracking(updated.id);
      if (next === "COMPLETED") await stopTracking();
    } catch (cause) {
      setStatusMsg(errorMessage(cause, "Trip update failed"));
    } finally {
      setLoading(false);
    }
  }

  async function signOut() {
    await stopTracking();
    await SecureStore.deleteItemAsync(SESSION_TOKEN_KEY);
    api.setToken(undefined);
    setUser(null);
    setTrips([]);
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
          <Text style={styles.kicker}>MATATU OS · DRIVER</Text>
          <Text style={styles.title}>Move people safely.</Text>
          <Text style={styles.muted}>Sign in to receive your duty assignments and broadcast trip position.</Text>

          <Text style={styles.label}>Phone</Text>
          <TextInput style={styles.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="+254 7xx xxx xxx" placeholderTextColor="#71717a" />

          <Text style={styles.label}>Password</Text>
          <TextInput style={styles.input} value={password} onChangeText={setPassword} secureTextEntry placeholder="Password" placeholderTextColor="#71717a" />

          {statusMsg ? <Text style={styles.error}>{statusMsg}</Text> : null}

          <TouchableOpacity style={styles.primaryButton} onPress={() => void login()} disabled={loading}>
            {loading ? <ActivityIndicator color="#09090b" /> : <Text style={styles.primaryButtonText}>Sign in</Text>}
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={styles.header}>
          <View>
            <Text style={styles.kicker}>MATATU OS · DRIVER</Text>
            <Text style={styles.headerTitle}>{user.displayName}</Text>
          </View>
          <TouchableOpacity style={styles.ghostButton} onPress={() => void signOut()}>
            <Text style={styles.ghostButtonText}>Sign out</Text>
          </TouchableOpacity>
        </View>

        <View style={isTracking ? styles.statusActive : styles.statusIdle}>
          <Text style={styles.statusText}>
            {isTracking ? "● Background GPS active" : "○ GPS standby"}
          </Text>
        </View>

        {statusMsg ? <Text style={styles.error}>{statusMsg}</Text> : null}

        <Text style={styles.sectionTitle}>Assigned trips · {trips.length}</Text>

        {trips.length === 0 ? <Text style={styles.muted}>No trips are assigned to you yet.</Text> : null}

        {trips.map(trip => (
          <View key={trip.id} style={styles.tripCard}>
            <View style={styles.tripHeader}>
              <Text style={styles.tripId}>#{trip.id.slice(0, 8)}</Text>
              <Text style={styles.tripStatus}>{trip.status.replace("_", " ")}</Text>
            </View>
            <Text style={styles.muted}>
              Scheduled {new Date(trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })}
            </Text>

            <View style={styles.actionRow}>
              {trip.status === "SCHEDULED" ? (
                <TouchableOpacity style={styles.actionButton} onPress={() => void changeStatus(trip, "BOARDING")} disabled={loading}>
                  <Text style={styles.actionButtonText}>Start boarding</Text>
                </TouchableOpacity>
              ) : null}
              {trip.status === "BOARDING" ? (
                <TouchableOpacity style={[styles.actionButton, styles.actionGo]} onPress={() => void changeStatus(trip, "IN_TRANSIT")} disabled={loading}>
                  <Text style={styles.actionButtonText}>Depart</Text>
                </TouchableOpacity>
              ) : null}
              {trip.status === "IN_TRANSIT" ? (
                <TouchableOpacity style={[styles.actionButton, styles.actionStop]} onPress={() => void changeStatus(trip, "COMPLETED")} disabled={loading}>
                  <Text style={styles.actionButtonText}>Complete trip</Text>
                </TouchableOpacity>
              ) : null}
              {trip.status === "COMPLETED" ? <Text style={styles.muted}>Journey completed.</Text> : null}
            </View>
          </View>
        ))}

        <View style={styles.supportCard}>
          <Text style={styles.sectionTitle}>Settings & help</Text>
          <Text style={styles.muted}>Background location is needed to keep the dispatcher updated when your screen is locked. Tracking starts only after a trip enters transit.</Text>
          <Text style={styles.muted}>If GPS is not updating, check location permissions and network access. Pending points are temporary and can be lost if the app is closed.</Text>
          <TouchableOpacity style={styles.settingsButton} onPress={() => void openDeviceSettings()}>
            <Text style={styles.ghostButtonText}>Open device app settings</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#09090b" },
  scroll: { padding: 16, gap: 12 },
  loginCard: { padding: 24, gap: 8 },
  kicker: { color: "#a1a1aa", fontSize: 11, fontWeight: "700", letterSpacing: 1.5 },
  title: { color: "#fafafa", fontSize: 24, fontWeight: "700" },
  headerTitle: { color: "#fafafa", fontSize: 22, fontWeight: "700" },
  muted: { color: "#a1a1aa", fontSize: 13 },
  label: { color: "#e4e4e7", fontSize: 12, fontWeight: "600", marginTop: 8 },
  input: { backgroundColor: "#18181b", color: "#fafafa", padding: 12, borderRadius: 8, borderWidth: 1, borderColor: "#27272a", fontSize: 16 },
  error: { color: "#f87171", fontSize: 13 },
  primaryButton: { backgroundColor: "#fafafa", padding: 14, borderRadius: 8, alignItems: "center", marginTop: 16 },
  primaryButtonText: { color: "#09090b", fontWeight: "700", fontSize: 16 },
  header: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  ghostButton: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: "#27272a" },
  ghostButtonText: { color: "#e4e4e7", fontSize: 12 },
  statusActive: { backgroundColor: "rgba(16, 185, 129, 0.12)", borderWidth: 1, borderColor: "#10b981", padding: 12, borderRadius: 8 },
  statusIdle: { backgroundColor: "#18181b", borderWidth: 1, borderColor: "#27272a", padding: 12, borderRadius: 8 },
  statusText: { color: "#e4e4e7", fontSize: 13, fontWeight: "600" },
  sectionTitle: { color: "#fafafa", fontSize: 18, fontWeight: "700", marginTop: 8 },
  tripCard: { backgroundColor: "#18181b", padding: 16, borderRadius: 10, borderWidth: 1, borderColor: "#27272a", gap: 6 },
  supportCard: { backgroundColor: "#18181b", padding: 16, borderRadius: 12, borderWidth: 1, borderColor: "#3f3f46", gap: 10, marginTop: 8, shadowColor: "#000", shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.3, shadowRadius: 14, elevation: 6 },
  settingsButton: { alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 9, borderRadius: 8, borderWidth: 1, borderColor: "#52525b" },
  tripHeader: { flexDirection: "row", justifyContent: "space-between" },
  tripId: { color: "#fafafa", fontWeight: "700" },
  tripStatus: { color: "#10b981", fontSize: 12, fontWeight: "700" },
  actionRow: { marginTop: 8 },
  actionButton: { backgroundColor: "#27272a", padding: 10, borderRadius: 6, alignItems: "center" },
  actionGo: { backgroundColor: "#10b981" },
  actionStop: { backgroundColor: "#dc2626" },
  actionButtonText: { color: "#fafafa", fontWeight: "700", fontSize: 14 }
});
