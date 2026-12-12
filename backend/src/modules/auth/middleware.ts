import type { NextFunction, Request, RequestHandler, Response } from "express";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam } from "../../http/validation.js";
import { env } from "../../config/env.js";
import { verifyAccessToken } from "./tokens.js";
import { isCreatorOwner } from "./creatorAccess.js";

const ABSOLUTE_SESSION_MS = env.SESSION_ABSOLUTE_HOURS * 60 * 60 * 1000;

export function isSessionPastAbsoluteLifetime(session: { createdAt: Date }): boolean {
  return session.createdAt.getTime() + ABSOLUTE_SESSION_MS <= Date.now();
}

export type AuthenticatedRequest = Request & {
  auth?: { userId: string; role: string; sessionId: string };
};

export const authenticate: RequestHandler = async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  try {
    const header = req.header("authorization");
    if (!header?.startsWith("Bearer ")) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");

    const { payload } = await verifyAccessToken(header.slice("Bearer ".length));
    if (typeof payload.sub !== "string" || typeof payload.sid !== "string" || typeof payload.role !== "string") {
      throw new HttpError(401, "Invalid authentication token", "AUTH_INVALID");
    }

    const session = await prisma.session.findUnique({
      where: { id: payload.sid },
      include: { user: { select: { role: true, phoneHash: true } } }
    });
    if (!session || session.userId !== payload.sub || session.revokedAt || session.expiresAt <= new Date() || isSessionPastAbsoluteLifetime(session)) {
      throw new HttpError(401, "Session expired or revoked", "SESSION_INVALID");
    }
    if (session.user.role === "CREATOR" && (!session.user.phoneHash || !isCreatorOwner(session.user.phoneHash))) {
      await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
      throw new HttpError(401, "This Creator account is not permitted to sign in.", "CREATOR_OWNER_ONLY");
    }
    if (session.user.role === "SACCO_ADMIN") {
      // Any membership row (including a REJECTED one) marks the account as reviewed; only a
      // brand-new, unprovisioned admin has no row at all and is still awaiting approval.
      const membership = await prisma.membership.findFirst({ where: { userId: session.userId }, select: { id: true } });
      if (!membership) {
        await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
        throw new HttpError(403, "Your administrator account is waiting for Creator approval.", "ADMIN_SIGNUP_PENDING");
      }
    }

    req.auth = { userId: payload.sub, role: payload.role, sessionId: session.id };
    next();
  } catch (error) {
    next(error instanceof HttpError ? error : new HttpError(401, "Invalid authentication token", "AUTH_INVALID"));
  }
};

export function requireRoles(...roles: string[]): RequestHandler {
  return (req: AuthenticatedRequest, _res, next) => {
    if (!req.auth || !roles.includes(req.auth.role)) {
      next(new HttpError(403, "Insufficient permissions", "FORBIDDEN"));
      return;
    }
    next();
  };
}

export const requireSaccoMembership: RequestHandler = async (req: AuthenticatedRequest, _res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    if (req.auth.role === "CREATOR") {
      next();
      return;
    }

    const membership = await prisma.membership.findUnique({
      where: { userId_saccoId: { userId: req.auth.userId, saccoId } },
      select: { status: true }
    });
    if (membership?.status !== "ACTIVE") {
      throw new HttpError(403, "You are not an active member of this SACCO", "SACCO_ACCESS_DENIED");
    }
    next();
  } catch (error) {
    next(error);
  }
};
