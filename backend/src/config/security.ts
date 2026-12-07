import type { IncomingMessage } from "node:http";
import type { HelmetOptions } from "helmet";

/**
 * Defense-in-depth controls for the Matatu OS API edge: HTTP security headers
 * (with a CSP tuned for a JSON + Server-Sent-Events API) and log redaction so
 * credentials never reach the log pipeline. Kept here so the policy is auditable
 * and testable in one place instead of scattered inline middleware.
 */

const isProduction = () => process.env.NODE_ENV === "production";

// CSP for a headless JSON API that streams SSE to the four apps. It serves no
// HTML and loads no third-party assets, so scripts/styles/objects are denied;
// connect-src allows same-origin SSE polling. upgrade-insecure-requests is only
// emitted in production, where transport is HTTPS.
export const securityHeaders: HelmetOptions = {
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      connectSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      scriptSrc: ["'none'"],
      styleSrc: ["'none'"],
      fontSrc: ["'none'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'none'"],
      frameAncestors: ["'none'"],
      manifestSrc: ["'none'"],
      upgradeInsecureRequests: isProduction() ? [] : null
    }
  },
  // The API is consumed cross-origin by the Creator/Admin/Driver/Passenger apps.
  // CORP must permit those reads; COOP/COEP stay same-origin to isolate context.
  crossOriginResourcePolicy: { policy: "cross-origin" },
  crossOriginOpenerPolicy: { policy: "same-origin" },
  hsts: { maxAge: 630_720_000, includeSubDomains: true, preload: false },
  referrerPolicy: { policy: "no-referrer" },
  frameguard: { action: "deny" },
  noSniff: true,
  xssFilter: true
};

type SerializableRequest = IncomingMessage & {
  id?: string | number | (() => string | number);
  originalUrl?: string;
};

/**
 * pino-http's default request serializer keeps `originalUrl` and the parsed
 * query. Daraja callback URLs carry the callback token in the query string, so
 * logging the full URL would hand anyone with log access the ability to forge
 * payment callbacks. Keep the path for correlation and drop the query entirely.
 */
export function safeRequestSerializer(req: SerializableRequest) {
  const rawUrl = req.originalUrl ?? req.url ?? "";
  return {
    id: typeof req.id === "function" ? req.id() : req.id,
    method: req.method,
    url: rawUrl.split("?")[0],
    headers: req.headers,
    remoteAddress: req.socket?.remoteAddress,
    remotePort: req.socket?.remotePort
  };
}

// Redact everything that could be a credential or PII secret from structured
// logs. pino-http serialises request headers, so authorization/cookie must be
// censored; token/password/phone/callback-secret body fields are covered for any
// future body logging. Censor keeps the key present so log volume is preserved.
export const logRedaction = {
  paths: [
    "req.headers.authorization",
    "req.headers.cookie",
    'req.headers["x-callback-token"]',
    'res.headers["set-cookie"]',
    "req.body.password",
    "req.body.currentPassword",
    "req.body.newPassword",
    "req.body.refreshToken",
    "req.body.accessToken",
    "req.body.token",
    "req.body.activationUrl",
    "req.body.email",
    "req.body.pin",
    "req.body.code",
    "req.body.secret",
    "req.body.consumerSecret",
    "req.body.passkey",
    "req.body.securityCredential"
  ],
  censor: "[redacted]"
};

// A caller may supply X-Request-Id for cross-service traces. Anything outside
// this shape (newlines, huge values) would end up in every log line, so it is
// replaced with a generated id instead.
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Daraja posts payment callbacks from a small pool of Safaricom addresses. They
 * authenticate with their own callback token and are idempotent by provider
 * event ID, so they must not compete with passenger traffic for the per-client
 * global budget; a busy SACCO would otherwise start dropping settlements.
 */
export function isProviderCallbackPath(path: string): boolean {
  return path === "/api/v1/subscriptions/mpesa/callback"
    || /^\/api\/(?:v1|creator|admin|driver|passenger)\/payments\/mpesa(?:\/|$)/.test(path);
}

/** Liveness/readiness probes are polled by the proxy and monitoring. */
export function isHealthProbePath(path: string): boolean {
  return /^\/api\/(?:v1|creator|admin|driver|passenger)\/health\/(?:live|ready)$/.test(path);
}
