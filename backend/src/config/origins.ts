const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// Development only: phones and tablets on the same Wi-Fi reach the dashboards by
// private LAN address. Production never trusts these; it requires the exact
// configured origins.
const PRIVATE_NETWORK_ORIGIN = /^https?:\/\/(10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/;

export function isPrivateNetworkOrigin(origin: string): boolean {
  return PRIVATE_NETWORK_ORIGIN.test(origin);
}

export function splitOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Returns why an origin cannot be trusted for CORS, or null when it is acceptable. */
export function originProblem(origin: string, production: boolean): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "must be an absolute URL such as https://admin.example.com";
  }
  if (url.origin !== origin.replace(/\/$/, "")) return "must be a bare origin without a path or query";
  if (!production) return null;
  if (LOOPBACK_HOSTS.has(url.hostname)) return "must not use localhost in production";
  if (url.protocol !== "https:") return "must use HTTPS in production";
  return null;
}
