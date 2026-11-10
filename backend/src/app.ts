import cors from "cors";
import { randomUUID } from "node:crypto";
import express, { type Express } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { env } from "./config/env.js";
import { logRedaction, securityHeaders } from "./config/security.js";
import { errorHandler, HttpError } from "./http/errors.js";
import { authRouter } from "./modules/auth/routes.js";
import { healthRouter } from "./modules/health/routes.js";
import { organizationsRouter } from "./modules/organizations/routes.js";
import { fleetRouter } from "./modules/fleet/routes.js";
import { routesRouter } from "./modules/routes/routes.js";
import { tripsRouter } from "./modules/trips/routes.js";
import { faresRouter } from "./modules/fares/routes.js";
import { trackingRouter } from "./modules/tracking/routes.js";
import { bookingsRouter } from "./modules/bookings/routes.js";
import { bookingAccountRouter } from "./modules/bookings/accountRoutes.js";
import { mpesaCallbackRouter, paymentsAdminRouter, paymentsRouter } from "./modules/payments/routes.js";
import { discoveryIndexRouter, discoveryRouter } from "./modules/discovery/routes.js";
import { financeRouter } from "./modules/finance/routes.js";
import { incidentsRouter } from "./modules/incidents/routes.js";
import { operationsRouter } from "./modules/operations/routes.js";
import { ratingsRouter } from "./modules/ratings/routes.js";

export function createApp(): Express {
  const app = express();
  const allowedOrigins = new Set([
    env.WEB_ORIGIN,
    ...(env.NODE_ENV === "development"
      ? [3000, 3001, 3002, 3003, 5173, 5174, 5175, 5176].flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`])
      : [])
  ]);
  // Development-only: allow the same apps when opened from a phone or tablet on the local network.
  const lanOriginPattern = /^https?:\/\/(10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/;
  const originAllowed = (origin: string) => allowedOrigins.has(origin) || (env.NODE_ENV === "development" && lanOriginPattern.test(origin));
  app.disable("x-powered-by");
  app.set("trust proxy", env.TRUST_PROXY);
  app.use(helmet(securityHeaders));
  app.use((req, res, next) => { const origin = req.header("origin"); if (origin && !originAllowed(origin)) { res.status(403).json({ error: { code: "CORS_ORIGIN_DENIED", message: "Origin is not allowed" } }); return; } next(); });
  app.use(cors({ origin: (origin, callback) => callback(null, !origin || originAllowed(origin)), credentials: true, exposedHeaders: ["X-Request-Id"] }));
  app.use((req, res, next) => { const requestId = req.header("x-request-id")?.trim() || randomUUID(); res.setHeader("X-Request-Id", requestId); next(); });
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Too many login attempts. Please wait before retrying." }, skipSuccessfulRequests: true });
  const refreshLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Too many refresh attempts. Please try again later." } });
  const paymentLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Too many payment requests. Please wait before retrying." } });
  const bookingLimiter = rateLimit({ windowMs: 5 * 60 * 1000, limit: 60, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Too many booking requests. Please slow down and retry shortly." } });
  app.use(rateLimit({ windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX, standardHeaders: "draft-7", legacyHeaders: false, skip: (req) => req.path === "/api/v1/health/live" || req.path === "/api/v1/health/ready" }));
  app.use(express.json({ limit: "100kb" }));
  app.use(pinoHttp({ level: env.LOG_LEVEL, redact: logRedaction }));

  app.get("/", (_req, res) => res.json({ name: "Matatu OS API", version: "v1", status: "ok" }));
  app.get("/api/v1", (_req, res) => res.json({ name: "Matatu OS API", version: "v1", status: "ok" }));
  app.use("/api/v1/health", healthRouter);
  app.use("/api/v1/auth/login", loginLimiter);
  app.use("/api/v1/auth/refresh", refreshLimiter);
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/saccos", organizationsRouter);
  app.use("/api/v1/saccos/:saccoId/vehicles", fleetRouter);
  app.use("/api/v1/discovery", discoveryIndexRouter);
  app.use("/api/v1/discovery/saccos/:saccoId", discoveryRouter);
  app.use("/api/v1/saccos/:saccoId/routes", routesRouter);
  app.use("/api/v1/saccos/:saccoId/bookings", bookingAccountRouter);
  app.use("/api/v1/saccos/:saccoId/trips", tripsRouter);
  app.use("/api/v1/saccos/:saccoId/routes/:routeId/fares", faresRouter);
  app.use("/api/v1/saccos/:saccoId/tracking", trackingRouter);
  app.use("/api/v1/saccos/:saccoId/trips/:tripId", trackingRouter);
  app.use("/api/v1/saccos/:saccoId/trips/:tripId/bookings", bookingLimiter, bookingsRouter);
  app.use("/api/v1/saccos/:saccoId/trips/:tripId/bookings/:bookingId/payments", paymentLimiter, paymentsRouter);
  app.use("/api/v1/payments/mpesa", mpesaCallbackRouter);
  app.use("/api/v1/payments", paymentsAdminRouter);
  app.use("/api/v1/saccos/:saccoId/finance", financeRouter);
  app.use("/api/v1/saccos/:saccoId/incidents", incidentsRouter);
  app.use("/api/v1/saccos/:saccoId/operations", operationsRouter);
  app.use("/api/v1/saccos/:saccoId/ratings", ratingsRouter);

  const roleNamespaces = ["creator", "admin", "driver", "passenger"] as const;
  for (const namespace of roleNamespaces) {
    app.use(`/api/${namespace}/health`, healthRouter);
    app.use(`/api/${namespace}/auth/login`, loginLimiter);
    app.use(`/api/${namespace}/auth/refresh`, refreshLimiter);
    app.use(`/api/${namespace}/auth`, authRouter);
    app.use(`/api/${namespace}/saccos`, organizationsRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/vehicles`, fleetRouter);
    app.use(`/api/${namespace}/discovery`, discoveryIndexRouter);
    app.use(`/api/${namespace}/discovery/saccos/:saccoId`, discoveryRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/routes`, routesRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/bookings`, bookingAccountRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/trips`, tripsRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/routes/:routeId/fares`, faresRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/tracking`, trackingRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/trips/:tripId`, trackingRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/trips/:tripId/bookings`, bookingLimiter, bookingsRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/trips/:tripId/bookings/:bookingId/payments`, paymentLimiter, paymentsRouter);
    app.use(`/api/${namespace}/payments/mpesa`, mpesaCallbackRouter);
    app.use(`/api/${namespace}/payments`, paymentsAdminRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/finance`, financeRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/incidents`, incidentsRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/operations`, operationsRouter);
    app.use(`/api/${namespace}/saccos/:saccoId/ratings`, ratingsRouter);
  }
  app.use((_req, _res, next) => next(new HttpError(404, "Route not found", "NOT_FOUND")));
  app.use(errorHandler);
  return app;
}
