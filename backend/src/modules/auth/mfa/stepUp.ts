import type { RequestHandler } from "express";
import { env } from "../../../config/env.js";
import { prisma } from "../../../db/prisma.js";
import { HttpError } from "../../../http/errors.js";
import { recordAudit } from "../../audit/audit.js";
import type { AuthenticatedRequest } from "../middleware.js";

export const STEP_UP_SCOPES = ["finance.disburse", "payments.integration.probe", "payments.credentials.manage", "staff.manage", "platform.provision", "billing.subscribe"] as const;
export type StepUpScope = (typeof STEP_UP_SCOPES)[number];

/** A step-up grant is single-use and short-lived; each money movement re-challenges. */
export const STEP_UP_TTL_MS = 5 * 60 * 1000;

/**
 * Gate for high-value actions. Roles outside `requiredRoles` pass unchanged, so
 * enforcement stays off until MFA_REQUIRED_ROLES is set deliberately. Otherwise
 * the caller needs a verified factor and an unconsumed, unexpired grant for the
 * exact scope. Consumption is a conditional update, so two parallel requests
 * cannot both spend the same grant.
 */
export function createStepUpMiddleware(scope: StepUpScope, requiredRoles: readonly string[]): RequestHandler {
  return async (req: AuthenticatedRequest, _res, next) => {
    try {
      if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
      if (!requiredRoles.includes(req.auth.role)) {
        next();
        return;
      }

      const factor = await prisma.mfaFactor.findFirst({
        where: { userId: req.auth.userId, verified: true, revokedAt: null },
        select: { id: true }
      });
      if (!factor) {
        throw new HttpError(428, "Enroll an authenticator app before this action", "MFA_ENROLLMENT_REQUIRED", { scope });
      }

      const now = new Date();
      const grant = await prisma.stepUpGrant.findFirst({
        where: { userId: req.auth.userId, scope, consumedAt: null, expiresAt: { gt: now } },
        orderBy: { createdAt: "desc" },
        select: { id: true }
      });
      if (!grant) {
        throw new HttpError(428, "Confirm this action with your authenticator code", "MFA_STEP_UP_REQUIRED", { scope });
      }

      const consumed = await prisma.stepUpGrant.updateMany({
        where: { id: grant.id, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now }
      });
      if (consumed.count !== 1) {
        throw new HttpError(428, "Confirm this action with your authenticator code", "MFA_STEP_UP_REQUIRED", { scope });
      }

      await recordAudit({
        actorId: req.auth.userId,
        action: "MFA_STEP_UP_CONSUMED",
        entity: "StepUpGrant",
        entityId: grant.id,
        metadata: { scope }
      });
      next();
    } catch (error) {
      next(error);
    }
  };
}

export const requireStepUp = (scope: StepUpScope): RequestHandler =>
  createStepUpMiddleware(scope, env.MFA_REQUIRED_ROLES);
