import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";
import { requireStepUp } from "../auth/mfa/stepUp.js";
import { isStkCallbackAmountValid } from "../payments/callbackValidation.js";
import { initiateStkPush, normalizePhone } from "../payments/provider.js";
import { peakActiveVehicles } from "./fleetPeak.js";
import { requireSubscriptionCallbackToken, subscriptionMpesaCredentials } from "./platformMpesa.js";
import { SUBSCRIPTION_TERM_DAYS, subscriptionPriceMinor, subscriptionTermEnd } from "./pricing.js";
import { buildSubscriptionSummary, toOrder } from "./summary.js";

const phoneField = z.string().min(9).max(20).refine((value) => {
  const digits = value.replace(/\D/g, "");
  return (digits.startsWith("254") && digits.length === 12) || (digits.startsWith("0") && digits.length === 10);
}, "Phone number must be a valid Kenyan mobile number");

const checkoutSchema = z.object({
  phone: phoneField,
  idempotencyKey: z.string().trim().min(16).max(128)
});

const grantSchema = z.object({
  note: z.string().trim().min(3).max(200),
  vehiclePeak: z.number().int().min(1).max(100_000).optional()
});

const PENDING_REUSE_MS = 5 * 60_000;

function accountReference(registration: string): string {
  const compact = registration.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return compact || "SUBSCRIPTION";
}

export const subscriptionRouter: Router = Router({ mergeParams: true });

subscriptionRouter.get("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
    res.json({ data: await buildSubscriptionSummary(saccoId) });
  } catch (error) {
    next(error);
  }
});

subscriptionRouter.post("/checkout", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), validate(checkoutSchema, "body"), requireStepUp("billing.subscribe"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO and authentication are required", "SUBSCRIPTION_TARGET_REQUIRED");
    const input = checkoutSchema.parse(req.body);

    const sacco = await prisma.sacco.findUnique({ where: { id: saccoId }, select: { id: true, registration: true, active: true } });
    if (!sacco) throw new HttpError(404, "SACCO not found", "SACCO_NOT_FOUND");
    if (!sacco.active) throw new HttpError(409, "This SACCO is inactive", "SACCO_INACTIVE");

    const credentials = subscriptionMpesaCredentials();
    if (!credentials) {
      throw new HttpError(503, "Platform M-Pesa is not configured for subscription payments", "SUBSCRIPTION_MPESA_NOT_CONFIGURED");
    }

    const existing = await prisma.subscription.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) {
      if (existing.saccoId !== saccoId) throw new HttpError(409, "Subscription idempotency key is already used", "SUBSCRIPTION_IDEMPOTENCY_REUSED");
      res.json({ data: toOrder(existing), idempotent: true });
      return;
    }

    const peak = await peakActiveVehicles(saccoId);
    const amountMinor = subscriptionPriceMinor(peak);
    const staleBefore = new Date(Date.now() - PENDING_REUSE_MS);

    const reservation = await prisma.$transaction(async (tx) => {
      // Serialise checkouts per SACCO so two taps cannot open two STK prompts.
      await tx.$queryRaw`SELECT "id" FROM "Sacco" WHERE "id" = ${saccoId} FOR UPDATE`;
      const pending = await tx.subscription.findFirst({
        where: { saccoId, source: "MPESA", status: "PENDING", createdAt: { gt: staleBefore } },
        orderBy: { createdAt: "desc" }
      });
      if (pending) return { pending, created: null };
      // Older attempts are left for the subscription sweep, which asks Daraja what happened
      // before cancelling them; a blind cancel here could discard a payment the payer completed.
      const created = await tx.subscription.create({
        data: {
          saccoId,
          source: "MPESA",
          status: "PENDING",
          vehiclePeak: peak,
          amountMinor,
          termDays: SUBSCRIPTION_TERM_DAYS,
          phone: normalizePhone(input.phone),
          idempotencyKey: input.idempotencyKey,
          createdById: req.auth!.userId
        }
      });
      return { pending: null, created };
    });

    if (reservation.pending) {
      res.status(202).json({
        data: toOrder(reservation.pending),
        idempotent: true,
        message: "A subscription payment is already pending. Complete it before starting another."
      });
      return;
    }
    const subscription = reservation.created;
    if (!subscription) throw new HttpError(500, "Subscription reservation failed", "SUBSCRIPTION_RESERVATION_FAILED");

    try {
      const stk = await initiateStkPush(credentials, {
        phone: input.phone,
        amountMinor,
        accountReference: accountReference(sacco.registration),
        description: `Premium subscription ${SUBSCRIPTION_TERM_DAYS} days`
      });
      if (!stk.CheckoutRequestID) throw new Error("M-Pesa did not return a checkout request ID");
      const updated = await prisma.subscription.update({
        where: { id: subscription.id },
        data: {
          checkoutRequestId: stk.CheckoutRequestID,
          ...(stk.MerchantRequestID !== undefined ? { merchantRequestId: stk.MerchantRequestID } : {})
        }
      });
      await recordAudit({
        actorId: req.auth.userId,
        action: "SUBSCRIPTION_STK_REQUESTED",
        entity: "Subscription",
        entityId: updated.id,
        metadata: { saccoId, amountMinor, vehiclePeak: peak, termDays: SUBSCRIPTION_TERM_DAYS, shortCode: credentials.shortCode }
      });
      res.status(202).json({ data: toOrder(updated), message: "Payment request sent. Premium activates when M-Pesa confirms." });
    } catch (error) {
      const reason = (error instanceof Error ? error.message : "M-Pesa request failed").slice(0, 200);
      await prisma.subscription.update({
        where: { id: subscription.id },
        data: { status: "CANCELLED", failureReason: reason }
      });
      await recordAudit({
        actorId: req.auth.userId,
        action: "SUBSCRIPTION_STK_FAILED",
        entity: "Subscription",
        entityId: subscription.id,
        metadata: { saccoId, amountMinor, error: reason }
      });
      throw new HttpError(502, reason, "MPESA_REQUEST_FAILED");
    }
  } catch (error) {
    next(error);
  }
});

subscriptionRouter.post("/grant", authenticate, requireRoles("CREATOR"), validate(grantSchema, "body"), requireStepUp("platform.provision"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO and authentication are required", "SUBSCRIPTION_TARGET_REQUIRED");
    const input = grantSchema.parse(req.body);
    const sacco = await prisma.sacco.findUnique({ where: { id: saccoId }, select: { id: true } });
    if (!sacco) throw new HttpError(404, "SACCO not found", "SACCO_NOT_FOUND");

    const now = new Date();
    const peak = input.vehiclePeak ?? (await peakActiveVehicles(saccoId));
    const active = await prisma.subscription.findFirst({
      where: { saccoId, status: "ACTIVE", expiresAt: { gt: now } },
      orderBy: { expiresAt: "desc" },
      select: { expiresAt: true }
    });
    const startsAt = active?.expiresAt && active.expiresAt > now ? active.expiresAt : now;
    const expiresAt = subscriptionTermEnd(startsAt, SUBSCRIPTION_TERM_DAYS);

    const granted = await prisma.$transaction(async (tx) => {
      const created = await tx.subscription.create({
        data: {
          saccoId,
          source: "MANUAL",
          status: "ACTIVE",
          vehiclePeak: peak,
          amountMinor: subscriptionPriceMinor(peak),
          termDays: SUBSCRIPTION_TERM_DAYS,
          idempotencyKey: `manual:${randomUUID()}`,
          startsAt,
          expiresAt,
          createdById: req.auth!.userId,
          grantedById: req.auth!.userId,
          note: input.note
        }
      });
      await tx.sacco.update({ where: { id: saccoId }, data: { plan: "PREMIUM" } });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "SUBSCRIPTION_GRANTED",
        entity: "Subscription",
        entityId: created.id,
        metadata: { saccoId, vehiclePeak: peak, amountMinor: created.amountMinor, startsAt: startsAt.toISOString(), expiresAt: expiresAt.toISOString(), note: input.note }
      }, tx);
      return created;
    });

    res.status(201).json({ data: { order: toOrder(granted), summary: await buildSubscriptionSummary(saccoId, now) } });
  } catch (error) {
    next(error);
  }
});

function queryString(req: import("express").Request, key: string): string | null {
  const value = req.query[key];
  return typeof value === "string" && value.trim() ? value : null;
}

export const subscriptionCallbackRouter: Router = Router();

subscriptionCallbackRouter.post("/mpesa/callback", async (req, res, next) => {
  try {
    const provided = queryString(req, "token")
      ?? req.header("x-callback-token")
      ?? req.header("authorization")?.replace(/^Bearer\s+/i, "")
      ?? null;
    requireSubscriptionCallbackToken(provided);

    const callback = req.body?.Body?.stkCallback;
    if (!callback || typeof callback.CheckoutRequestID !== "string" || typeof callback.ResultCode !== "number") {
      throw new HttpError(400, "Invalid M-Pesa callback", "MPESA_CALLBACK_INVALID");
    }
    const metadata = Array.isArray(callback.CallbackMetadata?.Item) ? callback.CallbackMetadata.Item : [];
    const receiptValue = metadata.find((item: { Name?: string }) => item.Name === "MpesaReceiptNumber")?.Value;
    const receipt = typeof receiptValue === "string" ? receiptValue : undefined;
    const amountValue = metadata.find((item: { Name?: string }) => item.Name === "Amount")?.Value;
    const callbackAmount = typeof amountValue === "number" ? amountValue : Number(amountValue);
    const resultDescription = typeof callback.ResultDesc === "string" ? callback.ResultDesc.slice(0, 200) : null;

    const subscription = await prisma.subscription.findUnique({
      where: { checkoutRequestId: callback.CheckoutRequestID },
      select: { id: true, saccoId: true, status: true, amountMinor: true, termDays: true, vehiclePeak: true }
    });
    if (!subscription) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });

    const verified = callback.ResultCode === 0 && isStkCallbackAmountValid(subscription.amountMinor, callbackAmount, receipt);
    const providerEventId = `subscription:${callback.CheckoutRequestID}:${callback.ResultCode}:${receipt ?? ""}`;
    const eventType = callback.ResultCode !== 0 ? "FAILURE" : verified ? "SUCCESS" : "RECONCILIATION_REQUIRED";

    const eventExisted = await prisma.paymentEvent.findUnique({ where: { providerEventId }, select: { id: true } });
    await prisma.paymentEvent.upsert({
      where: { providerEventId },
      create: {
        paymentId: null,
        provider: "MPESA",
        providerEventId,
        eventType,
        payload: {
          scope: "subscription",
          subscriptionId: subscription.id,
          checkoutRequestId: callback.CheckoutRequestID,
          resultCode: callback.ResultCode,
          resultDescription,
          amountKes: Number.isFinite(callbackAmount) ? callbackAmount : null,
          receipt: receipt ?? null
        }
      },
      update: {}
    });

    if (callback.ResultCode !== 0) {
      if (!eventExisted) {
        await prisma.subscription.updateMany({
          where: { id: subscription.id, status: "PENDING" },
          data: { status: "CANCELLED", failureReason: resultDescription ?? `M-Pesa result code ${callback.ResultCode}` }
        });
      }
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (!verified) {
      console.warn("Subscription STK callback requires reconciliation", { providerEventId, subscriptionId: subscription.id });
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (eventExisted) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });

    try {
      await prisma.$transaction(async (tx) => {
        const fresh = await tx.subscription.findUnique({
          where: { id: subscription.id },
          select: { id: true, saccoId: true, status: true, termDays: true }
        });
        if (!fresh || fresh.status === "ACTIVE" || fresh.status === "EXPIRED") return;
        const now = new Date();
        const currentActive = await tx.subscription.findFirst({
          where: { saccoId: fresh.saccoId, status: "ACTIVE", expiresAt: { gt: now } },
          orderBy: { expiresAt: "desc" },
          select: { expiresAt: true }
        });
        const startsAt = currentActive?.expiresAt && currentActive.expiresAt > now ? currentActive.expiresAt : now;
        const claimed = await tx.subscription.updateMany({
          where: { id: fresh.id, status: fresh.status },
          data: {
            status: "ACTIVE",
            startsAt,
            expiresAt: subscriptionTermEnd(startsAt, fresh.termDays),
            failureReason: null,
            ...(receipt ? { providerRef: receipt } : {})
          }
        });
        if (claimed.count !== 1) return;
        await tx.sacco.update({ where: { id: fresh.saccoId }, data: { plan: "PREMIUM" } });
        await recordAudit({
          actorId: null,
          action: "SUBSCRIPTION_ACTIVATED",
          entity: "Subscription",
          entityId: fresh.id,
          metadata: {
            saccoId: fresh.saccoId,
            providerEventId,
            amountMinor: subscription.amountMinor,
            vehiclePeak: subscription.vehiclePeak,
            termDays: fresh.termDays,
            startsAt: startsAt.toISOString(),
            latePayment: fresh.status === "CANCELLED"
          }
        }, tx);
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002") {
        await prisma.paymentEvent.updateMany({ where: { providerEventId }, data: { eventType: "RECONCILIATION_REQUIRED" } });
        console.warn("Subscription payment receipt is already linked to another term", { providerEventId, subscriptionId: subscription.id });
        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      }
      throw error;
    }

    res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    next(error);
  }
});
