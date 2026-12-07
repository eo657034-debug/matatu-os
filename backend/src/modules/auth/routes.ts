import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { env } from "../../config/env.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { createPrismaRateLimitStore, limiterScope } from "../../security/prismaRateLimitStore.js";
import { blindIndexPhone } from "../../security/fieldCrypto.js";
import { normalizeStaffPhone } from "../organizations/staffInvites.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { authenticate, isSessionPastAbsoluteLifetime, type AuthenticatedRequest } from "./middleware.js";
import { createSessionSecret, hashSessionToken, issueAccessToken } from "./tokens.js";
import { DurableLoginAttemptTracker } from "./durableAttempts.js";
import { observeLoginFailure } from "../../security/anomaly.js";
import { mfaRouter } from "./mfa/routes.js";
import { invitesRouter } from "./invites.js";

const loginSchema = z.object({
  phone: z.string().min(9).max(20),
  password: z.string().min(8).max(128)
});

const passengerRegistrationSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(9).max(20),
  password: z.string().min(8).max(128)
});

const refreshSchema = z.object({
  refreshToken: z.string().min(32).max(256)
});

const failedLoginAttempts = new DurableLoginAttemptTracker("login");
const passengerRegistrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("passenger-registration") }),
  message: { error: { code: "PASSENGER_REGISTRATION_RATE_LIMITED", message: "Too many account registration attempts. Please try again later." } }
});

type RefreshOutcome =
  | { kind: "reused" }
  | { kind: "invalid" }
  | { kind: "expired" }
  | { kind: "rotated"; sessionId: string; userId: string; role: string; expiresAt: Date };

function normalizePhoneNumber(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  return digits;
}

function getLoginAttemptKey(ip: string | undefined, phone: string): string {
  const normalizedPhone = normalizePhoneNumber(phone);
  return `${(ip ?? "unknown").trim()}:${normalizedPhone}`;
}

export const authRouter: Router = Router();

authRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

authRouter.use("/mfa", mfaRouter);
authRouter.use("/invites", invitesRouter);

authRouter.post("/register", passengerRegistrationLimiter, validate(passengerRegistrationSchema, "body"), async (req, res, next) => {
  try {
    const input = passengerRegistrationSchema.parse(req.body);
    const phone = normalizeStaffPhone(input.phone);
    const phoneHash = blindIndexPhone(phone);
    const passwordHash = await hashPassword(input.password);
    const refreshToken = createSessionSecret();
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12);
    const created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${phoneHash}, 0))`;
      const existing = await tx.user.findUnique({ where: { phoneHash }, select: { id: true } });
      if (existing) throw new HttpError(409, "An account already uses this phone number. Sign in instead.", "AUTH_PHONE_IN_USE");

      const user = await tx.user.create({
        data: { phone: `+${phone}`, displayName: input.name, passwordHash, role: "PASSENGER" },
        select: { id: true, displayName: true, role: true }
      });
      const session = await tx.session.create({
        data: { userId: user.id, tokenHash: hashSessionToken(refreshToken), expiresAt }
      });
      await tx.auditEvent.create({
        data: {
          actorId: user.id,
          action: "AUTH_PASSENGER_REGISTERED",
          entity: "User",
          entityId: user.id,
          metadata: { ip: req.ip ?? null, userAgent: req.header("user-agent") ?? null }
        }
      });
      return { user, sessionId: session.id };
    });
    const accessToken = await issueAccessToken(created.user.id, created.user.role, created.sessionId, expiresAt);
    res.status(201).json({
      data: {
        accessToken,
        refreshToken,
        expiresAt: expiresAt.toISOString(),
        user: created.user
      }
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002"
      && "meta" in error && typeof error.meta === "object" && error.meta !== null
      && "target" in error.meta && String(error.meta.target).includes("phoneHash")) {
      next(new HttpError(409, "An account already uses this phone number. Sign in instead.", "AUTH_PHONE_IN_USE"));
      return;
    }
    next(error);
  }
});

authRouter.post("/login", validate(loginSchema, "body"), async (req, res, next) => {
  try {
    const { phone, password } = loginSchema.parse(req.body);
    const normalizedPhone = normalizePhoneNumber(phone);
    const attemptKey = getLoginAttemptKey(req.ip, normalizedPhone);
    if (await failedLoginAttempts.isLocked(attemptKey)) {
      throw new HttpError(429, "Too many failed login attempts. Please try again later.", "AUTH_RATE_LIMITED");
    }

    const candidatePhones = Array.from(new Set([phone, normalizedPhone, phone.startsWith("+") ? phone.replace(/\D/g, "") : `+${phone.replace(/\D/g, "")}`]));
    const user = await prisma.user.findFirst({ where: { phone: { in: candidatePhones } } });
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      await failedLoginAttempts.recordFailure(attemptKey);
      await observeLoginFailure(req.ip ?? "unknown");
      throw new HttpError(401, "Invalid phone number or password", "AUTH_INVALID");
    }

    await failedLoginAttempts.clear(attemptKey);

    const sessionSecret = createSessionSecret();
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12);
    const session = await prisma.$transaction(async (tx) => {
      const created = await tx.session.create({
        data: { userId: user.id, tokenHash: hashSessionToken(sessionSecret), expiresAt }
      });
      await tx.auditEvent.create({
        data: {
          actorId: user.id,
          action: "AUTH_LOGIN",
          entity: "User",
          entityId: user.id,
          metadata: { ip: req.ip ?? null, userAgent: req.header("user-agent") ?? null }
        }
      });
      return created;
    });
    const accessToken = await issueAccessToken(user.id, user.role, session.id, expiresAt);

    res.json({
      data: {
        accessToken,
        refreshToken: sessionSecret,
        expiresAt: expiresAt.toISOString(),
        user: { id: user.id, displayName: user.displayName, role: user.role }
      }
    });
  } catch (error) {
    next(error);
  }
});

authRouter.post("/refresh", validate(refreshSchema, "body"), async (req, res, next) => {
  try {
    const { refreshToken } = refreshSchema.parse(req.body);
    const presentedHash = hashSessionToken(refreshToken);
    const newRefreshToken = createSessionSecret();
    const newTokenHash = hashSessionToken(newRefreshToken);
    const now = new Date();
    const outcome = await prisma.$transaction<RefreshOutcome>(async (tx) => {
      const revokeReusedToken = async (sessionId: string, userId: string) => {
        const revoked = await tx.session.updateMany({
          where: { id: sessionId, prevTokenHash: presentedHash, revokedAt: null },
          data: { revokedAt: now, prevTokenHash: null }
        });
        if (revoked.count === 0) return false;

        await tx.auditEvent.create({
          data: {
            actorId: userId,
            action: "TOKEN_REUSE_DETECTED",
            entity: "Session",
            entityId: sessionId,
            metadata: { ip: req.ip ?? null }
          }
        });
        return true;
      };

      const findAndRevokeReusedToken = async () => {
        const reused = await tx.session.findFirst({
          where: { prevTokenHash: presentedHash, revokedAt: null },
          select: { id: true, userId: true }
        });
        return reused ? revokeReusedToken(reused.id, reused.userId) : false;
      };

      const session = await tx.session.findFirst({
        where: { tokenHash: presentedHash },
        include: { user: { select: { role: true } } }
      });

      if (!session) {
        return { kind: await findAndRevokeReusedToken() ? "reused" as const : "invalid" as const };
      }
      if (session.revokedAt || session.expiresAt <= now) {
        return { kind: "invalid" as const };
      }
      if (isSessionPastAbsoluteLifetime(session)) {
        const expired = await tx.session.updateMany({
          where: { id: session.id, tokenHash: presentedHash, revokedAt: null },
          data: { revokedAt: now }
        });
        if (expired.count > 0) return { kind: "expired" as const };
        return { kind: await findAndRevokeReusedToken() ? "reused" as const : "invalid" as const };
      }

      const newExpiresAt = new Date(Math.min(
        now.getTime() + 1000 * 60 * 60 * 12,
        session.createdAt.getTime() + env.SESSION_ABSOLUTE_HOURS * 60 * 60 * 1000
      ));
      const rotated = await tx.session.updateMany({
        where: { id: session.id, tokenHash: presentedHash, revokedAt: null, expiresAt: { gt: now } },
        data: { prevTokenHash: presentedHash, tokenHash: newTokenHash, expiresAt: newExpiresAt }
      });

      if (rotated.count === 0) {
        return { kind: await findAndRevokeReusedToken() ? "reused" as const : "invalid" as const };
      }

      await tx.auditEvent.create({
        data: {
          actorId: session.userId,
          action: "AUTH_REFRESH",
          entity: "Session",
          entityId: session.id,
          metadata: { ip: req.ip ?? null }
        }
      });

      return {
        kind: "rotated" as const,
        sessionId: session.id,
        userId: session.userId,
        role: session.user.role,
        expiresAt: newExpiresAt
      };
    });

    if (outcome.kind === "reused") {
      throw new HttpError(401, "Refresh token reuse detected. Please sign in again.", "SESSION_REUSE_DETECTED");
    }
    if (outcome.kind === "expired") {
      throw new HttpError(401, "Session has reached its maximum lifetime. Please sign in again.", "SESSION_EXPIRED");
    }
    if (outcome.kind === "invalid") {
      throw new HttpError(401, "Refresh token is invalid or expired", "SESSION_INVALID");
    }

    const accessToken = await issueAccessToken(outcome.userId, outcome.role, outcome.sessionId, outcome.expiresAt);

    res.json({
      data: {
        accessToken,
        refreshToken: newRefreshToken,
        expiresAt: outcome.expiresAt.toISOString()
      }
    });
  } catch (error) {
    next(error);
  }
});

authRouter.get("/me", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.auth!.userId },
      select: { id: true, phone: true, displayName: true, role: true, memberships: { select: { saccoId: true, status: true } } }
    });
    if (!user) throw new HttpError(401, "User no longer exists", "AUTH_INVALID");
    res.json({ data: user });
  } catch (error) {
    next(error);
  }
});

authRouter.post("/logout", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    await prisma.session.update({ where: { id: req.auth!.sessionId }, data: { revokedAt: new Date() } });
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});
