import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { recordAudit } from "../audit/audit.js";
import { createPayout, reconcilePayout } from "./payouts.js";

const b2cDisburseSchema = z.object({
  phone: z.string().min(9).max(20),
  amountMinor: z.number().int().positive(),
  remarks: z.string().trim().min(3).max(100),
  accountType: z.enum(["VEHICLE_OWNER_PAYOUT", "DRIVER_DAILY_ALLOWANCE"]),
  idempotencyKey: z.string().trim().min(16).max(128)
});

const reconcilePayoutSchema = z.object({
  resolution: z.enum(["PAID", "FAILED"]),
  note: z.string().trim().min(3).max(200)
});

const splitRuleSchema = z.object({
  saccoFeePercent: z.number().min(0).max(100),
  platformFeePercent: z.number().min(0).max(100),
  ownerSharePercent: z.number().min(0).max(100)
}).refine(
  (data) => Math.abs(data.saccoFeePercent + data.platformFeePercent + data.ownerSharePercent - 100) < 0.01,
  { message: "Percentages must add up to exactly 100%" }
);

export const financeRouter: Router = Router({ mergeParams: true });

financeRouter.get("/ledger", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const [entries, accrualAggregates, settledAggregates] = await Promise.all([
      prisma.financialLedgerEntry.findMany({
        where: { saccoId },
        orderBy: { createdAt: "desc" },
        take: 100
      }),
      prisma.financialLedgerEntry.groupBy({
        by: ["accountType"],
        where: { saccoId, payoutId: null },
        _sum: { amountMinor: true }
      }),
      prisma.financialLedgerEntry.aggregate({
        where: { saccoId, payoutId: { not: null } },
        _sum: { amountMinor: true }
      })
    ]);

    const summary = {
      saccoShareMinor: accrualAggregates.find((a) => a.accountType === "SACCO_REVENUE_SHARE")?._sum.amountMinor ?? 0,
      platformFeeMinor: accrualAggregates.find((a) => a.accountType === "PLATFORM_FEE")?._sum.amountMinor ?? 0,
      ownerPayoutMinor: accrualAggregates.find((a) => a.accountType === "VEHICLE_OWNER_PAYOUT")?._sum.amountMinor ?? 0,
      driverAllowanceMinor: accrualAggregates.find((a) => a.accountType === "DRIVER_DAILY_ALLOWANCE")?._sum.amountMinor ?? 0,
      payoutsSettledMinor: settledAggregates._sum.amountMinor ?? 0
    };

    res.json({
      data: {
        summary,
        entries
      }
    });
  } catch (error) {
    next(error);
  }
});

financeRouter.get("/split-rule", authenticate, requireSaccoMembership, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const rule = await prisma.revenueSplitRule.findFirst({ where: { saccoId, active: true } });
    res.json({
      data: rule ?? {
        saccoFeePercent: 10.0,
        platformFeePercent: 2.5,
        ownerSharePercent: 87.5,
        active: true,
        isDefault: true
      }
    });
  } catch (error) {
    next(error);
  }
});

financeRouter.post("/split-rule", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), validate(splitRuleSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const input = splitRuleSchema.parse(req.body);

    const rule = await prisma.revenueSplitRule.upsert({
      where: { saccoId_active: { saccoId, active: true } },
      create: { saccoId, ...input, active: true },
      update: { ...input }
    });

    await recordAudit({
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      action: "REVENUE_SPLIT_UPDATED",
      entity: "RevenueSplitRule",
      entityId: rule.id,
      metadata: { saccoId, ...input }
    });

    res.json({ data: rule });
  } catch (error) {
    next(error);
  }
});


financeRouter.post("/disburse", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), validate(b2cDisburseSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and authentication are required", "SACCO_ID_REQUIRED");

    const input = b2cDisburseSchema.parse(req.body);
    const result = await createPayout({ saccoId, actorId: req.auth.userId, ...input });

    res.status(result.payout.status === "PENDING" ? 202 : 200).json({
      data: {
        payout: result.payout,
        message: result.message
      }
    });
  } catch (error) {
    next(error);
  }
});

financeRouter.get("/payouts", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const payouts = await prisma.payout.findMany({
      where: { saccoId },
      orderBy: { requestedAt: "desc" },
      take: 100
    });
    res.json({ data: payouts });
  } catch (error) {
    next(error);
  }
});

financeRouter.patch("/payouts/:payoutId/reconcile", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), validate(reconcilePayoutSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const payoutId = routeParam(req, "payoutId");
    if (!saccoId || !payoutId || !req.auth) throw new HttpError(400, "SACCO and payout IDs are required", "PAYOUT_ID_REQUIRED");
    const input = reconcilePayoutSchema.parse(req.body);
    const payout = await reconcilePayout({ saccoId, payoutId, actorId: req.auth.userId, ...input });
    res.json({ data: payout });
  } catch (error) {
    next(error);
  }
});
