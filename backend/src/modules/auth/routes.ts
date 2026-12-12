import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { env } from "../../config/env.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { verifyPassword } from "./passwords.js";
import { authenticate, isSessionPastAbsoluteLifetime, type AuthenticatedRequest } from "./middleware.js";
import { createSessionSecret, hashSessionToken, issueAccessToken } from "./tokens.js";
import { DurableLoginAttemptTracker } from "./durableAttempts.js";
import { observeLoginFailure } from "../../security/anomaly.js";
import { mfaRouter } from "./mfa/routes.js";
import { invitesRouter } from "./invites.js";
import { passengerRegistrationRouter } from "./passengerRegistration.js";
import { adminRegistrationRouter } from "./adminRegistration.js";
import { isCreatorOwner } from "./creatorAccess.js";

const loginSchema = z.object({
  phone: z.string().min(9).max(20),
  password: z.string().min(8).max(128)
});

const refreshSchema = z.object({
  refreshToken: z.string().min(32).max(256)
});

const failedLoginAttempts = new DurableLoginAttemptTracker("login");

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
authRouter.use("/passenger", passengerRegistrationRouter);
authRouter.use("/admin", adminRegistrationRouter);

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
    if (user.role === "CREATOR" && (!user.phoneHash || !isCreatorOwner(user.phoneHash))) {
      await failedLoginAttempts.recordFailure(attemptKey);
      await observeLoginFailure(req.ip ?? "unknown");
      throw new HttpError(401, "Invalid phone number or password", "AUTH_INVALID");
    }

    if (user.role === "SACCO_ADMIN") {
      const activeMembership = await prisma.membership.findFirst({
        where: { userId: user.id, status: "ACTIVE" },
        select: { id: true }
      });
      if (!activeMembership) {
        // Any membership row (even REJECTED/SUSPENDED) means the account was reviewed; the
        // downstream membership guard decides access. Only an unprovisioned admin has none.
        const anyMembership = await prisma.membership.findFirst({ where: { userId: user.id }, select: { id: true } });
        if (!anyMembership) {
          throw new HttpError(403, "Your administrator account is waiting for Creator approval.", "ADMIN_SIGNUP_PENDING");
        }
      }
    }

    await failedLoginAttempts.clear(attemptKey);

    const sessionSecret = createSessionSecret();
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12);
    const session = await prisma.session.create({
      data: { userId: user.id, tokenHash: hashSessionToken(sessionSecret), expiresAt }
    });
    const accessToken = await issueAccessToken(user.id, user.role, session.id, expiresAt);

    await prisma.auditEvent.create({
      data: {
        actorId: user.id,
        action: "AUTH_LOGIN",
        entity: "User",
        entityId: user.id,
        metadata: { ip: req.ip ?? null, userAgent: req.header("user-agent") ?? null }
      }
    });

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
    const session = await prisma.session.findFirst({
      where: { tokenHash: presentedHash },
      include: { user: { select: { role: true, phoneHash: true } } }
    });
    if (!session) {
      // The presented token is not the current one. If it matches the hash we
      // superseded on the last rotation, a stolen/rotated token is being
      // replayed: revoke the whole session and fail closed (token-theft
      // containment), then audit the reuse.
      const reused = await prisma.session.findFirst({
        where: { prevTokenHash: presentedHash, revokedAt: null }
      });
      if (reused) {
        await prisma.session.update({ where: { id: reused.id }, data: { revokedAt: new Date(), prevTokenHash: null } });
        await prisma.auditEvent.create({
          data: {
            actorId: reused.userId,
            action: "TOKEN_REUSE_DETECTED",
            entity: "Session",
            entityId: reused.id,
            metadata: { ip: req.ip ?? null }
          }
        });
        throw new HttpError(401, "Refresh token reuse detected. Please sign in again.", "SESSION_REUSE_DETECTED");
      }
      throw new HttpError(401, "Refresh token is invalid or expired", "SESSION_INVALID");
    }
    if (session.revokedAt || session.expiresAt <= new Date()) {
      throw new HttpError(401, "Refresh token is invalid or expired", "SESSION_INVALID");
    }
    if (session.user.role === "SACCO_ADMIN") {
      const membership = await prisma.membership.findFirst({ where: { userId: session.userId }, select: { id: true } });
      if (!membership) {
        await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
        throw new HttpError(403, "Your administrator account is waiting for Creator approval.", "ADMIN_SIGNUP_PENDING");
      }
    }
    if (session.user.role === "CREATOR" && (!session.user.phoneHash || !isCreatorOwner(session.user.phoneHash))) {
      await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      throw new HttpError(401, "This Creator account is not permitted to sign in.", "CREATOR_OWNER_ONLY");
    }
    if (isSessionPastAbsoluteLifetime(session)) {
      await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      throw new HttpError(401, "Session has reached its maximum lifetime. Please sign in again.", "SESSION_EXPIRED");
    }

    const newRefreshToken = createSessionSecret();
    const renewedExpiresAt = Date.now() + 1000 * 60 * 60 * 12;
    const absoluteExpiresAt = session.createdAt.getTime() + env.SESSION_ABSOLUTE_HOURS * 60 * 60 * 1000;
    const newExpiresAt = new Date(Math.min(renewedExpiresAt, absoluteExpiresAt));
    await prisma.session.update({
      where: { id: session.id },
      data: { prevTokenHash: session.tokenHash, tokenHash: hashSessionToken(newRefreshToken), expiresAt: newExpiresAt }
    });

    const accessToken = await issueAccessToken(session.userId, session.user.role, session.id, newExpiresAt);

    await prisma.auditEvent.create({
      data: {
        actorId: session.userId,
        action: "AUTH_REFRESH",
        entity: "Session",
        entityId: session.id,
        metadata: { ip: req.ip ?? null }
      }
    });

    res.json({
      data: {
        accessToken,
        refreshToken: newRefreshToken,
        expiresAt: newExpiresAt.toISOString()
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
