import { useEffect, useMemo, useState } from "react";
import { CircleMarker, MapContainer, Popup, TileLayer, useMap } from "react-leaflet";
import { io } from "socket.io-client";
import "leaflet/dist/leaflet.css";
import "./map.css";

export interface LiveTripMapItem {
  tripId: string;
  status: string;
  route: { name: string; origin?: string; destination?: string };
  vehicle: { fleetNumber: string; plateNumber?: string };
  location: { latitude: number; longitude: number; recordedAt: string } | null;
  isFresh: boolean;
}

interface LiveLeafletMapProps {
  title: string;
  items: LiveTripMapItem[];
  saccoId: string;
  apiBaseUrl: string;
  token?: string;
  emptyMessage?: string;
  tileUrl?: string | undefined;
  tileAttribution?: string | undefined;
}

const defaultCenter: [number, number] = [-1.2864, 36.8172];
const freshnessWindowMs = 90_000;
// Public OpenStreetMap tiles are for local development only; production must set VITE_MAP_TILE_URL.
const defaultTileUrl = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const defaultTileAttribution = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

function MapViewport({ items }: { items: LiveTripMapItem[] }) {
  const map = useMap();
  const points = useMemo(() => items.flatMap((item) => item.location
    ? [[item.location.latitude, item.location.longitude] as [number, number]]
    : []), [items]);

  useEffect(() => {
    const singlePoint = points[0];
    if (points.length === 1 && singlePoint) {
      if (map.getZoom() < 12) map.setView(singlePoint, 12);
      else map.panTo(singlePoint, { animate: false });
    } else if (points.length > 1) {
      map.fitBounds(points, { padding: [28, 28], maxZoom: 13 });
    } else {
      map.setView(defaultCenter, 6);
    }
  }, [map, points]);

  return null;
}

export function LiveLeafletMap({ title, items, saccoId, apiBaseUrl, token, emptyMessage, tileUrl, tileAttribution }: LiveLeafletMapProps) {
  const [trackedItems, setTrackedItems] = useState(items);
  const [connection, setConnection] = useState<"connecting" | "live" | "reconnecting" | "unavailable" | "waiting">("connecting");
  const [now, setNow] = useState(Date.now);
  const tripIds = useMemo(() => items.map((item) => item.tripId).sort(), [items]);
  const tripKey = tripIds.join(",");

  useEffect(() => {
    setTrackedItems((current) => items.map((item) => {
      const local = current.find((candidate) => candidate.tripId === item.tripId);
      if (!local?.location) return item;
      const localTime = Date.parse(local.location.recordedAt);
      const serverTime = item.location ? Date.parse(item.location.recordedAt) : Number.NEGATIVE_INFINITY;
      return localTime > serverTime ? local : item;
    }));
  }, [items]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!tripIds.length) {
      setConnection("waiting");
      return;
    }
    if (!token || !saccoId) {
      setConnection("unavailable");
      return;
    }

    const socket = io(apiBaseUrl, { auth: { token }, reconnection: true });
    const onConnect = () => {
      setConnection("live");
      for (const tripId of tripIds) {
        socket.emit("trip:subscribe", { saccoId, tripId }, (result: { ok: boolean }) => {
          if (!result.ok) setConnection("unavailable");
        });
      }
    };
    const onDisconnect = () => setConnection("reconnecting");
    const onConnectError = () => setConnection("reconnecting");
    const onLocation = (event: { tripId: string; location: NonNullable<LiveTripMapItem["location"]>; isFresh: boolean }) => {
      if (!tripIds.includes(event.tripId)) return;
      setTrackedItems((current) => current.map((item) => item.tripId === event.tripId
        ? { ...item, location: event.location, isFresh: event.isFresh }
        : item));
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.on("tracking:location", onLocation);
    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.off("tracking:location", onLocation);
      socket.disconnect();
    };
  }, [apiBaseUrl, saccoId, token, tripKey]);

  const locations = trackedItems.map((item) => {
    const location = item.location;
    const fresh = Boolean(location && item.isFresh && now - Date.parse(location.recordedAt) <= freshnessWindowMs);
    return { item, location, fresh };
  });
  const locatedCount = locations.filter((entry) => entry.location).length;
  const freshCount = locations.filter((entry) => entry.fresh).length;

  return <section aria-label={title} className="live-map">
    <div className="live-map-head">
      <div>
        <h2 className="live-map-heading">{title}</h2>
        <p className="live-map-summary">
          {locatedCount} of {trackedItems.length} buses have coordinates · {freshCount} fresh within 90 seconds
        </p>
      </div>
      <span role="status" aria-live="polite" className="live-map-status" data-state={connection}>
        {connection === "live" ? "Live GPS updates" : connection === "reconnecting" ? "Reconnecting · showing last reports" : connection === "waiting" ? "Waiting for in-transit buses" : "Live updates unavailable"}
      </span>
    </div>
    <div className="live-map-frame">
      <MapContainer
        center={defaultCenter}
        zoom={6}
        scrollWheelZoom={false}
        className="live-map-canvas"
        aria-label={`${title} map`}
      >
        <TileLayer
          attribution={tileAttribution?.trim() || defaultTileAttribution}
          url={tileUrl?.trim() || defaultTileUrl}
        />
        <MapViewport items={trackedItems} />
        {locations.map(({ item, location, fresh }) => location ? <CircleMarker
          key={item.tripId}
          center={[location.latitude, location.longitude]}
          radius={9}
          pathOptions={{ className: fresh ? "map-marker map-marker--fresh" : "map-marker map-marker--stale", color: fresh ? "#075943" : "#8a6b2f", fillColor: fresh ? "#1fbd8c" : "#d8bd7d", fillOpacity: 0.92, weight: 3 }}
        >
          <Popup>
            <strong>{item.vehicle.fleetNumber}{item.vehicle.plateNumber ? ` · ${item.vehicle.plateNumber}` : ""}</strong><br />
            {item.route.name}{item.route.origin && item.route.destination ? `: ${item.route.origin} to ${item.route.destination}` : ""}<br />
            {fresh ? "Fresh GPS" : "Last known position · stale"} · {new Date(location.recordedAt).toLocaleTimeString("en-KE")}
          </Popup>
        </CircleMarker> : null)}
      </MapContainer>
      {trackedItems.length === 0 && <p className="live-map-empty">{emptyMessage ?? "No buses are currently reporting an in-transit location."}</p>}
      {trackedItems.length > 0 && locatedCount === 0 && <p className="live-map-empty">No GPS coordinates have been reported yet. The map will place buses only after a real driver report arrives.</p>}
      <p className="live-map-footnote">
        Bus locations are driver-reported and may be delayed.
      </p>
    </div>
  </section>;
}
