import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { requireSaccoFeature } from "../auth/entitlements.js";
import { requireStepUp } from "../auth/mfa/stepUp.js";
import { recordAudit } from "../audit/audit.js";
import { createPayout, approvePayout, reconcilePayout } from "./payouts.js";
import { observePayoutBurst } from "../../security/anomaly.js";

const b2cDisburseSchema = z.object({
  phone: z.string().min(9).max(20),
  amountMinor: z.number().int().positive().max(env.PAYOUT_MAX_PER_TRANSACTION_MINOR, `Amount exceeds the per-transaction limit of ${env.PAYOUT_MAX_PER_TRANSACTION_MINOR} minor units`),
  remarks: z.string().trim().min(3).max(100),
  accountType: z.enum(["VEHICLE_OWNER_PAYOUT", "DRIVER_DAILY_ALLOWANCE"]),
  idempotencyKey: z.string().trim().min(16).max(128)
});

const reconcilePayoutSchema = z.object({
  resolution: z.enum(["PAID", "FAILED"]),
  note: z.string().trim().min(3).max(200)
});

const paymentsQuerySchema = z.object({
  status: z.enum(["PENDING", "VERIFIED", "FAILED", "REFUNDED"]).optional(),
  from: z.string().trim().min(1).max(40).optional(),
  to: z.string().trim().min(1).max(40).optional()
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

financeRouter.get("/ledger", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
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

financeRouter.get("/payments", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    const parsed = paymentsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, "Payment query is invalid", "VALIDATION_ERROR", parsed.error.issues);

    const tableWhere: Record<string, unknown> = { booking: { trip: { saccoId } } };
    if (parsed.data.status) tableWhere.status = parsed.data.status;
    const createdAt: Record<string, Date> = {};
    if (parsed.data.from) createdAt.gte = new Date(parsed.data.from);
    if (parsed.data.to) createdAt.lte = new Date(parsed.data.to);
    if (Object.keys(createdAt).length) tableWhere.createdAt = createdAt;

    const [payments, byStatus, byProvider] = await Promise.all([
      prisma.payment.findMany({
        where: tableWhere,
        orderBy: { createdAt: "desc" },
        take: 200,
        select: {
          id: true, provider: true, providerRef: true, merchantRequestId: true, phone: true,
          amountMinor: true, currency: true, status: true, createdAt: true, verifiedAt: true,
          booking: { select: { reference: true, passenger: { select: { displayName: true } }, tripId: true, trip: { select: { route: { select: { name: true } }, vehicle: { select: { plateNumber: true } } } } } }
        }
      }),
      prisma.payment.groupBy({ by: ["status"], where: { booking: { trip: { saccoId } } }, _count: { _all: true }, _sum: { amountMinor: true } }),
      prisma.payment.groupBy({ by: ["provider"], where: { booking: { trip: { saccoId } }, status: "VERIFIED" }, _sum: { amountMinor: true } })
    ]);

    const status = (name: string) => byStatus.find((row) => row.status === name);
    const totals = {
      verifiedCount: status("VERIFIED")?._count._all ?? 0,
      verifiedMinor: status("VERIFIED")?._sum.amountMinor ?? 0,
      pendingCount: status("PENDING")?._count._all ?? 0,
      pendingMinor: status("PENDING")?._sum.amountMinor ?? 0,
      failedCount: status("FAILED")?._count._all ?? 0,
      refundedCount: status("REFUNDED")?._count._all ?? 0,
      mpesaMinor: byProvider.filter((row) => row.provider !== "CASH").reduce((sum, row) => sum + (row._sum.amountMinor ?? 0), 0),
      cashMinor: byProvider.filter((row) => row.provider === "CASH").reduce((sum, row) => sum + (row._sum.amountMinor ?? 0), 0),
      currency: "KES"
    };

    res.setHeader("Cache-Control", "no-store");
    res.json({
      data: {
        generatedAt: new Date().toISOString(),
        totals,
        transactions: payments.map((payment) => ({
          id: payment.id,
          provider: payment.provider,
          providerRef: payment.providerRef,
          merchantRequestId: payment.merchantRequestId,
          phone: payment.phone,
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          status: payment.status,
          createdAt: payment.createdAt.toISOString(),
          verifiedAt: payment.verifiedAt ? payment.verifiedAt.toISOString() : null,
          bookingReference: payment.booking.reference,
          passengerName: payment.booking.passenger.displayName,
          tripId: payment.booking.tripId,
          routeName: payment.booking.trip.route?.name ?? "",
          vehiclePlate: payment.booking.trip.vehicle?.plateNumber ?? null
        }))
      }
    });
  } catch (error) {
    next(error);
  }
});

financeRouter.get("/split-rule", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), async (req, res, next) => {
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

financeRouter.post("/split-rule", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN"), validate(splitRuleSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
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


financeRouter.post("/disburse", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN"), requireStepUp("finance.disburse"), validate(b2cDisburseSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and authentication are required", "SACCO_ID_REQUIRED");

    const input = b2cDisburseSchema.parse(req.body);
    const result = await createPayout({ saccoId, actorId: req.auth.userId, ...input });
    await observePayoutBurst(saccoId);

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

financeRouter.get("/payouts", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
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

financeRouter.post("/payouts/:payoutId/approve", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN"), requireStepUp("finance.disburse"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const payoutId = routeParam(req, "payoutId");
    if (!saccoId || !payoutId || !req.auth) throw new HttpError(400, "SACCO and payout IDs are required", "PAYOUT_ID_REQUIRED");
    const payout = await approvePayout({ saccoId, payoutId, actorId: req.auth.userId });
    await observePayoutBurst(saccoId);
    res.status(202).json({
      data: {
        payout,
        message: "Payout approved and submitted to M-Pesa. Settlement is pending the provider result callback."
      }
    });
  } catch (error) {
    next(error);
  }
});

financeRouter.patch("/payouts/:payoutId/reconcile", authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN"), requireStepUp("finance.disburse"), validate(reconcilePayoutSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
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
