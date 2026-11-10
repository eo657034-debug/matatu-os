import type { NextFunction, RequestHandler, Response } from "express";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam } from "../../http/validation.js";
import type { AuthenticatedRequest } from "./middleware.js";

// Premium capability groups. A SACCO's plan decides which of these its OWN staff may use.
// Platform CREATOR oversight is always unconditional and never gated here.
export type SaccoFeature =
  | "fleet_map_tracking"
  | "analytics_exports"
  | "finance_ledger_payouts"
  | "incidents_crm";

const PREMIUM_FEATURES: ReadonlySet<SaccoFeature> = new Set<SaccoFeature>([
  "fleet_map_tracking",
  "analytics_exports",
  "finance_ledger_payouts",
  "incidents_crm"
]);

const BASIC_FEATURES: ReadonlySet<SaccoFeature> = new Set<SaccoFeature>([]);

export function planHasFeature(plan: "BASIC" | "PREMIUM", feature: SaccoFeature): boolean {
  if (plan === "PREMIUM") return PREMIUM_FEATURES.has(feature);
  return BASIC_FEATURES.has(feature);
}

// Resolve the tenant's plan and enforce the entitlement. CREATOR bypasses; core transactional
// flows (booking, payment, driver GPS writes, passenger tracking, ratings) are never wrapped by
// this guard, so a BASIC SACCO can still operate — only premium management tooling is gated.
export function requireSaccoFeature(feature: SaccoFeature): RequestHandler {
  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    try {
      if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
      const saccoId = routeParam(req, "saccoId");
      if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
      if (req.auth.role === "CREATOR") {
        next();
        return;
      }

      const sacco = await prisma.sacco.findUnique({ where: { id: saccoId }, select: { plan: true } });
      if (!sacco) throw new HttpError(404, "SACCO not found", "SACCO_NOT_FOUND");

      if (!planHasFeature(sacco.plan, feature)) {
        throw new HttpError(
          403,
          `This feature requires a Premium plan. Contact a platform administrator to upgrade ${saccoId}.`,
          "PLAN_UPGRADE_REQUIRED",
          { feature, plan: sacco.plan }
        );
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
