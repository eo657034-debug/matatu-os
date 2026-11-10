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
    "req.body.pin",
    "req.body.consumerSecret",
    "req.body.passkey",
    "req.body.securityCredential"
  ],
  censor: "[redacted]"
};
