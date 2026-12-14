import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, requireRoles, type AuthenticatedRequest } from "../auth/middleware.js";
import { requireStepUp } from "../auth/mfa/stepUp.js";
import { hasB2cCapability, hasStkCapability, initiateStkPush, normalizePhone, probeMpesaCredentials, registerC2bUrls } from "./provider.js";
import { authorizeSaccoCallback, platformCredentials, resolveSaccoMpesa } from "./tenantMpesa.js";
import { paymentsReadiness } from "./readiness.js";
import { publishSaccoEvent } from "../../realtime/socket.js";
import { buildTicketSms } from "../notifications/sms.js";
import { enqueueSms } from "../../jobs/outbox.js";
import { recordPaymentSplitLedger } from "../finance/ledger.js";
import { parseB2cResult, settlePayoutResult } from "../finance/payouts.js";
import { recordAudit } from "../audit/audit.js";
import { isC2bConfirmationValid, isStkCallbackAmountValid } from "./callbackValidation.js";

const paymentSchema = z.object({
  phone: z.string().min(9).max(20).refine((value) => {
    const digits = value.replace(/\D/g, "");
    return (digits.startsWith("254") && digits.length === 12) || (digits.startsWith("0") && digits.length === 10);
  }, "Phone number must be a valid Kenyan mobile number"),
  idempotencyKey: z.string().trim().min(16).max(128)
});

export const paymentsRouter: Router = Router({ mergeParams: true });

paymentsRouter.post("/stk", authenticate, validate(paymentSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const bookingId = routeParam(req, "bookingId");
    const tripId = routeParam(req, "tripId");
    const saccoId = routeParam(req, "saccoId");
    if (!bookingId || !tripId || !saccoId || !req.auth) throw new HttpError(400, "Payment target and authentication are required", "PAYMENT_TARGET_REQUIRED");
    const mpesa = await resolveSaccoMpesa(saccoId);
    if (!mpesa || !hasStkCapability(mpesa.credentials)) {
      throw new HttpError(503, "M-Pesa is not configured for this SACCO", "MPESA_NOT_CONFIGURED");
    }
    const input = paymentSchema.parse(req.body);
    const booking = await prisma.booking.findFirst({ where: { id: bookingId, tripId, trip: { saccoId } } });
    if (!booking || booking.passengerId !== req.auth.userId) throw new HttpError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.status === "CONFIRMED") throw new HttpError(409, "Booking is already confirmed", "BOOKING_ALREADY_CONFIRMED");
    if (booking.status !== "HELD" || !booking.holdExpiresAt || booking.holdExpiresAt <= new Date()) throw new HttpError(409, "Booking hold has expired", "BOOKING_EXPIRED");
    if (!booking.fareAmountMinor) throw new HttpError(409, "Booking does not have a locked fare", "FARE_NOT_LOCKED");
    const fareAmountMinor = booking.fareAmountMinor;
    const existing = await prisma.payment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) {
      if (existing.bookingId !== booking.id) throw new HttpError(409, "Payment idempotency key is already used", "PAYMENT_IDEMPOTENCY_REUSED");
      res.json({ data: existing, idempotent: true });
      return;
    }
    const staleBefore = new Date(Date.now() - 5 * 60_000);
    const reservation = await prisma.$transaction(async (tx) => {
      // Serialise STK starts for the same booking. Without this lock two
      // concurrent requests could each see no pending payment and both charge.
      await tx.$queryRaw`SELECT "id" FROM "Booking" WHERE "id" = ${booking.id} FOR UPDATE`;
      const fresh = await tx.booking.findUnique({
        where: { id: booking.id },
        select: { status: true, holdExpiresAt: true }
      });
      if (!fresh || fresh.status !== "HELD" || !fresh.holdExpiresAt || fresh.holdExpiresAt <= new Date()) {
        throw new HttpError(409, "Booking hold has expired", "BOOKING_EXPIRED");
      }
      const pending = await tx.payment.findFirst({
        where: {
          bookingId: booking.id,
          provider: "MPESA",
          status: "PENDING",
          createdAt: { gt: staleBefore }
        },
        orderBy: { createdAt: "desc" }
      });
      if (pending) return { pending, created: null };
      // Close abandoned attempts so the one-pending-payment index allows a
      // retry. If M-Pesa later reports success for a closed attempt, the
      // callback records it as RECONCILIATION_REQUIRED instead of crediting it.
      await tx.payment.updateMany({
        where: {
          bookingId: booking.id,
          provider: "MPESA",
          status: "PENDING",
          createdAt: { lte: staleBefore }
        },
        data: { status: "FAILED" }
      });
      const created = await tx.payment.create({
        data: {
          bookingId: booking.id,
          idempotencyKey: input.idempotencyKey,
          provider: "MPESA",
          phone: normalizePhone(input.phone),
          amountMinor: fareAmountMinor,
          currency: booking.currency,
          status: "PENDING"
        }
      });
      return { pending: null, created };
    });

    if (reservation.pending) {
      res.status(202).json({
        data: reservation.pending,
        idempotent: true,
        message: "A payment request is already pending. Complete it before starting another."
      });
      return;
    }
    const payment = reservation.created;
    try {
      const stk = await initiateStkPush(mpesa.credentials, { phone: input.phone, amountMinor: booking.fareAmountMinor, accountReference: booking.reference, description: `Matatu booking ${booking.reference}` });
      if (!stk.CheckoutRequestID) throw new Error("M-Pesa did not return a checkout request ID");
      const updated = await prisma.payment.update({ where: { id: payment.id }, data: { checkoutRequestId: stk.CheckoutRequestID, ...(stk.MerchantRequestID !== undefined ? { merchantRequestId: stk.MerchantRequestID } : {}) } });
      await recordAudit({
        actorId: req.auth.userId,
        action: "PAYMENT_STK_REQUESTED",
        entity: "Payment",
        entityId: updated.id,
        metadata: { bookingId: booking.id, tripId: booking.tripId, amountMinor: updated.amountMinor, mpesaSource: mpesa.source, shortCode: mpesa.credentials.shortCode }
      });
      publishSaccoEvent(String(saccoId), "payment:updated", { payment: updated, bookingId: booking.id, tripId }, String(tripId));
      res.status(202).json({ data: updated, message: "Payment request sent. Confirmation will follow from the verified M-Pesa callback." });
    } catch (error) {
      await prisma.payment.update({ where: { id: payment.id }, data: { status: "FAILED" } });
      await recordAudit({
        actorId: req.auth.userId,
        action: "PAYMENT_STK_FAILED",
        entity: "Payment",
        entityId: payment.id,
        metadata: { bookingId: booking.id, tripId: booking.tripId, error: error instanceof Error ? error.message : "Unknown error" }
      });
      throw new HttpError(502, error instanceof Error ? error.message : "M-Pesa request failed", "MPESA_REQUEST_FAILED");
    }
  } catch (error) {
    next(error);
  }
});

export const mpesaCallbackRouter: Router = Router();

function queryString(req: import("express").Request, key: string): string | null {
  const value = req.query[key];
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Authorises a Daraja callback. When the URL names a SACCO that has its own M-Pesa account, that
 * SACCO's token is required; otherwise the platform token is accepted (development/demo only,
 * because production requires tenant credentials). Returns the tenant the callback is bound to.
 */
async function requireMpesaCallbackAuthorization(req: import("express").Request) {
  const provided = queryString(req, "token")
    ?? req.header("authorization")?.replace(/^Bearer\s+/i, "")
    ?? req.header("x-callback-token")
    ?? null;
  return authorizeSaccoCallback(queryString(req, "saccoId"), provided);
}

const c2bConfirmationSchema = z.object({
  TransactionType: z.string().optional(),
  TransID: z.string().min(4).max(64),
  TransTime: z.string().optional(),
  TransAmount: z.coerce.number().positive(),
  BusinessShortCode: z.string().optional(),
  BillRefNumber: z.string().min(1).max(64),
  InvoiceNumber: z.string().optional(),
  OrgAccountBalance: z.string().optional(),
  ThirdPartyTransID: z.string().optional(),
  MSISDN: z.string().min(9).max(20),
  FirstName: z.string().optional(),
  MiddleName: z.string().optional(),
  LastName: z.string().optional()
});

mpesaCallbackRouter.post("/callback", async (req, res, next) => {
  try {
    const callbackAuth = await requireMpesaCallbackAuthorization(req);

    const callback = req.body?.Body?.stkCallback;
    if (!callback || typeof callback.CheckoutRequestID !== "string" || typeof callback.ResultCode !== "number") throw new HttpError(400, "Invalid M-Pesa callback", "MPESA_CALLBACK_INVALID");
    const metadata = Array.isArray(callback.CallbackMetadata?.Item) ? callback.CallbackMetadata.Item : [];
    const receiptValue = metadata.find((item: any) => item.Name === "MpesaReceiptNumber")?.Value;
    const receipt = typeof receiptValue === "string" ? receiptValue : undefined;
    const amountValue = metadata.find((item: any) => item.Name === "Amount")?.Value;
    const callbackAmount = typeof amountValue === "number" ? amountValue : Number(amountValue);
    const merchantRequestId = typeof callback.MerchantRequestID === "string" ? callback.MerchantRequestID : undefined;
    const providerEventId = `mpesa:${callback.CheckoutRequestID}:${callback.ResultCode}:${receipt ?? ""}`;
    const payment = await prisma.payment.findUnique({
      where: { checkoutRequestId: callback.CheckoutRequestID },
      include: { booking: { select: { trip: { select: { saccoId: true } } } } }
    });
    if (!payment) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    if (callbackAuth.saccoId && payment.booking.trip.saccoId !== callbackAuth.saccoId) {
      // The URL says one tenant but the checkout belongs to another: refuse rather than move money.
      throw new HttpError(400, "M-Pesa callback does not belong to this SACCO", "MPESA_CALLBACK_TENANT_MISMATCH");
    }
    const verified = callback.ResultCode === 0
      && isStkCallbackAmountValid(payment.amountMinor, callbackAmount, receipt);
    const callbackPayload = {
      checkoutRequestId: callback.CheckoutRequestID,
      merchantRequestId: merchantRequestId ?? null,
      resultCode: callback.ResultCode,
      resultDescription: typeof callback.ResultDesc === "string" ? callback.ResultDesc.slice(0, 200) : null,
      amountKes: Number.isFinite(callbackAmount) ? callbackAmount : null,
      receipt: receipt ?? null
    };
    const eventExisted = await prisma.paymentEvent.findUnique({ where: { providerEventId }, select: { id: true } });
    const event = await prisma.paymentEvent.upsert({
      where: { providerEventId },
      create: {
        paymentId: payment.id,
        provider: "MPESA",
        providerEventId,
        eventType: callback.ResultCode !== 0 ? "FAILURE" : verified ? "SUCCESS" : "RECONCILIATION_REQUIRED",
        payload: callbackPayload
      },
      update: {}
    });
    if (!eventExisted && callback.ResultCode === 0 && payment.status !== "PENDING" && payment.status !== "VERIFIED") {
      // A success arrived for an attempt we already closed (stale retry or a
      // duplicate charge). The money may have moved, so surface it for an
      // operator instead of silently ignoring it.
      await prisma.paymentEvent.update({ where: { id: event.id }, data: { eventType: "RECONCILIATION_REQUIRED" } });
      console.warn("M-Pesa success for a non-pending payment requires reconciliation", {
        providerEventId,
        paymentId: payment.id,
        paymentStatus: payment.status
      });
    } else if (callback.ResultCode === 0 && !verified && payment.status === "PENDING") {
      await prisma.paymentEvent.update({ where: { id: event.id }, data: { eventType: "RECONCILIATION_REQUIRED" } });
      console.warn("M-Pesa STK transaction requires reconciliation", { providerEventId, paymentId: payment.id });
    } else if (payment.status === "PENDING") {
      const settlement = await prisma.$transaction(async (tx: any) => {
        const paymentClaim = await (tx as any).payment.updateMany({
          where: { id: payment.id, status: "PENDING" },
          data: {
            status: callback.ResultCode === 0 ? "VERIFIED" : "FAILED",
            ...(receipt ? { providerRef: receipt } : {}),
            ...(callback.ResultCode === 0 ? { verifiedAt: new Date() } : {})
          }
        });
        if (paymentClaim.count !== 1) return "IGNORED" as const;
        if (callback.ResultCode !== 0) return "FAILED" as const;

        const now = new Date();
        const bookingClaim = await (tx as any).booking.updateMany({
          where: { id: payment.bookingId, status: "HELD", holdExpiresAt: { gt: now } },
          data: { status: "CONFIRMED", confirmedAt: now }
        });
        if (bookingClaim.count !== 1) {
          await (tx as any).paymentEvent.update({
            where: { id: event.id },
            data: { eventType: "RECONCILIATION_REQUIRED" }
          });
          return "RECONCILIATION_REQUIRED" as const;
        }

        const bookingForSplit = await (tx as any).booking.findUnique({
          where: { id: payment.bookingId },
          include: { trip: { select: { saccoId: true, vehicle: { select: { ownerId: true } } } } }
        });
        if (bookingForSplit) {
          await recordPaymentSplitLedger(tx, {
            saccoId: bookingForSplit.trip.saccoId,
            paymentId: payment.id,
            tripId: bookingForSplit.tripId,
            vehicleOwnerUserId: bookingForSplit.trip.vehicle?.ownerId,
            grossAmountMinor: payment.amountMinor,
            currency: payment.currency,
            reference: receipt ?? payment.id
          });
        }
        await recordAudit({
          actorId: null,
          action: "PAYMENT_VERIFIED",
          entity: "Payment",
          entityId: payment.id,
          metadata: {
            provider: "MPESA",
            providerEventId,
            bookingId: payment.bookingId,
            tripId: bookingForSplit?.tripId ?? null,
            amountMinor: payment.amountMinor
          }
        }, tx);
        return "VERIFIED" as const;
      }, { maxWait: 30_000, timeout: 30_000 });

      const booking = await prisma.booking.findUnique({
        where: { id: payment.bookingId },
        select: {
          id: true,
          reference: true,
          seats: true,
          fareAmountMinor: true,
          currency: true,
          tripId: true,
          passenger: { select: { phone: true } },
          trip: {
            select: {
              saccoId: true,
              scheduledAt: true,
              sacco: { select: { name: true } },
              route: { select: { origin: true, destination: true } },
              vehicle: { select: { plateNumber: true } }
            }
          }
        }
      });
      if (booking) {
        publishSaccoEvent(booking.trip.saccoId, settlement === "RECONCILIATION_REQUIRED" ? "payment:reconciliation" : "payment:updated", { paymentId: payment.id, bookingId: booking.id, status: settlement, providerEventId }, booking.tripId);
        if (settlement === "VERIFIED" && booking.passenger.phone) {
          const smsText = buildTicketSms({
            saccoName: booking.trip.sacco.name,
            bookingReference: booking.reference,
            routeOrigin: booking.trip.route.origin,
            routeDestination: booking.trip.route.destination,
            plateNumber: booking.trip.vehicle.plateNumber,
            departureTime: new Date(booking.trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" }),
            seats: booking.seats,
            amountMinor: booking.fareAmountMinor,
            currency: booking.currency
          });
          await enqueueSms({ to: booking.passenger.phone, message: smsText, dedupeKey: `ticket-sms:${payment.id}` });
        }
      }
    }
    res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    next(error);
  }
});

// Daraja B2C Result callback (URL registered with Safaricom as ResultURL)
mpesaCallbackRouter.post("/b2c/result", async (req, res, next) => {
  try {
    const callbackAuth = await requireMpesaCallbackAuthorization(req);
    const parsed = parseB2cResult(req.body);
    if (!parsed || (!parsed.conversationId && !parsed.originatorConversationId && !parsed.transactionId)) {
      throw new HttpError(400, "Invalid M-Pesa B2C result payload", "B2C_RESULT_INVALID");
    }

    try {
      const settlement = await settlePayoutResult({ parsed, timedOut: false, saccoId: callbackAuth.saccoId });
      if (settlement.status === "UNMATCHED" || settlement.status === "RECONCILIATION_REQUIRED") {
        console.warn("M-Pesa B2C result requires reconciliation", { payoutId: settlement.payoutId ?? null, status: settlement.status });
      }
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        console.warn("M-Pesa B2C result conflicts with an existing provider reference", { transactionId: parsed.transactionId ?? null });
        res.json({ ResultCode: 0, ResultDesc: "Received; reconciliation required" });
        return;
      }
      throw error;
    }

    res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    next(error);
  }
});

// Daraja B2C queue timeout callback (URL registered with Safaricom as QueueTimeOutURL)
mpesaCallbackRouter.post("/b2c/timeout", async (req, res, next) => {
  try {
    const callbackAuth = await requireMpesaCallbackAuthorization(req);
    const parsed = parseB2cResult(req.body);
    if (!parsed || (!parsed.conversationId && !parsed.originatorConversationId && !parsed.transactionId)) {
      throw new HttpError(400, "Invalid M-Pesa B2C timeout payload", "B2C_TIMEOUT_INVALID");
    }

    const settlement = await settlePayoutResult({ parsed, timedOut: true, saccoId: callbackAuth.saccoId });
    if (settlement.status === "UNMATCHED") {
      console.warn("M-Pesa B2C timeout is unmatched", { conversationId: parsed.conversationId ?? null });
    }
    res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    next(error);
  }
});

// Daraja C2B Validation Webhook (URL Registered with Safaricom)
mpesaCallbackRouter.post("/c2b/validation", async (req, res, next) => {
  try {
    const callbackAuth = await requireMpesaCallbackAuthorization(req);
    if (!callbackAuth.saccoId) {
      throw new HttpError(400, "C2B callbacks must be bound to a SACCO", "MPESA_CALLBACK_TENANT_REQUIRED");
    }
    const billReference = z.object({
      BillRefNumber: z.string().trim().min(1).max(64),
      BusinessShortCode: z.union([z.string(), z.number()]).optional()
    }).safeParse(req.body);
    if (!billReference.success) {
      return res.json({ ResultCode: "C2B00012", ResultDesc: "Rejected: Bill reference number is required" });
    }

    const mpesa = await resolveSaccoMpesa(callbackAuth.saccoId);
    if (!mpesa || !hasStkCapability(mpesa.credentials)) {
      return res.json({ ResultCode: "C2B00012", ResultDesc: "Rejected: this SACCO is not accepting M-Pesa payments" });
    }
    if (billReference.data.BusinessShortCode !== undefined && String(billReference.data.BusinessShortCode) !== mpesa.credentials.shortCode) {
      return res.json({ ResultCode: "C2B00012", ResultDesc: "Rejected: short code does not match this SACCO" });
    }

    const booking = await prisma.booking.findFirst({
      where: {
        OR: [
          { reference: billReference.data.BillRefNumber },
          { id: billReference.data.BillRefNumber }
        ],
        trip: { saccoId: callbackAuth.saccoId }
      },
      select: { status: true, holdExpiresAt: true }
    });

    if (!booking) {
      return res.json({ ResultCode: "C2B00012", ResultDesc: "Rejected: Booking reference not found" });
    }

    if (booking.status !== "HELD" || !booking.holdExpiresAt || booking.holdExpiresAt <= new Date()) {
      return res.json({ ResultCode: "C2B00013", ResultDesc: "Rejected: Booking is not accepting payment" });
    }

    return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    next(error);
  }
});

// Daraja C2B Confirmation Webhook (Official Paybill / Till confirmation)
mpesaCallbackRouter.post("/c2b/confirmation", async (req, res, next) => {
  try {
    const callbackAuth = await requireMpesaCallbackAuthorization(req);
    if (!callbackAuth.saccoId) {
      throw new HttpError(400, "C2B callbacks must be bound to a SACCO", "MPESA_CALLBACK_TENANT_REQUIRED");
    }
    const parseResult = c2bConfirmationSchema.safeParse(req.body);
    if (!parseResult.success) {
      throw new HttpError(400, "Invalid C2B confirmation payload", "C2B_PAYLOAD_INVALID", parseResult.error.issues);
    }
    const c2b = parseResult.data;
    const providerEventId = `c2b:${c2b.TransID}`;
    const mpesa = await resolveSaccoMpesa(callbackAuth.saccoId);

    // Money has already moved by the time a confirmation arrives, so an unconfigured or
    // mismatched account is recorded for an operator instead of being rejected.
    if (!mpesa) {
      await prisma.paymentEvent.upsert({
        where: { providerEventId },
        create: {
          provider: "MPESA_C2B",
          providerEventId,
          eventType: "RECONCILIATION_REQUIRED",
          payload: { transactionId: c2b.TransID, billReference: c2b.BillRefNumber, saccoId: callbackAuth.saccoId, reason: "SACCO_M_PESA_NOT_CONFIGURED" }
        },
        update: {}
      });
      console.warn("M-Pesa C2B confirmation for a SACCO without M-Pesa credentials", { providerEventId, saccoId: callbackAuth.saccoId });
      return res.json({ ResultCode: 0, ResultDesc: "Received; reconciliation required" });
    }

    const booking = await prisma.booking.findFirst({
      where: {
        OR: [
          { reference: c2b.BillRefNumber },
          { id: c2b.BillRefNumber }
        ],
        trip: { saccoId: callbackAuth.saccoId }
      },
      include: {
        passenger: { select: { phone: true } },
        trip: {
          select: {
            saccoId: true,
            scheduledAt: true,
            sacco: { select: { name: true } },
            route: { select: { origin: true, destination: true } },
            vehicle: { select: { plateNumber: true } }
          }
        }
      }
    });

    const amountMinor = Math.round(c2b.TransAmount * 100);
    const now = new Date();
    const callbackPayload = {
      transactionId: c2b.TransID,
      billReference: c2b.BillRefNumber,
      amountMinor,
      businessShortCode: c2b.BusinessShortCode ?? null,
      saccoId: callbackAuth.saccoId
    };

    let settlement: { status: "VERIFIED" | "RECONCILIATION_REQUIRED" | "UNMATCHED"; paymentId?: string };
    try {
      settlement = await prisma.$transaction(async (tx: any) => {
        if (!booking) {
          await (tx as any).paymentEvent.create({
            data: { provider: "MPESA_C2B", providerEventId, eventType: "UNMATCHED_REFERENCE", payload: callbackPayload }
          });
          return { status: "UNMATCHED" as const };
        }

        const valid = isC2bConfirmationValid({
          expectedAmountMinor: booking.fareAmountMinor,
          receivedAmountKes: c2b.TransAmount,
          expectedShortCode: mpesa.credentials.shortCode,
          receivedShortCode: c2b.BusinessShortCode,
          bookingStatus: booking.status,
          holdExpiresAt: booking.holdExpiresAt,
          now
        });
        const event = await (tx as any).paymentEvent.create({
          data: {
            provider: "MPESA_C2B",
            providerEventId,
            eventType: valid ? "RECEIVED" : "RECONCILIATION_REQUIRED",
            payload: callbackPayload
          }
        });
        if (!valid) return { status: "RECONCILIATION_REQUIRED" as const };

        const claimedBooking = await (tx as any).booking.updateMany({
          where: { id: booking.id, status: "HELD", holdExpiresAt: { gt: now }, fareAmountMinor: amountMinor },
          data: { status: "CONFIRMED", confirmedAt: now }
        });
        if (claimedBooking.count !== 1) {
          await (tx as any).paymentEvent.update({
            where: { id: event.id },
            data: { eventType: "RECONCILIATION_REQUIRED" }
          });
          return { status: "RECONCILIATION_REQUIRED" as const };
        }

        const payment = await (tx as any).payment.create({
          data: {
            bookingId: booking.id,
            provider: "MPESA_C2B",
            providerRef: c2b.TransID,
            idempotencyKey: `C2B-${c2b.TransID}`,
            phone: normalizePhone(c2b.MSISDN),
            amountMinor,
            currency: "KES",
            status: "VERIFIED",
            verifiedAt: now
          }
        });
        await (tx as any).paymentEvent.update({
          where: { id: event.id },
          data: { paymentId: payment.id, eventType: "SUCCESS" }
        });

        const bookingForSplit = await (tx as any).booking.findUnique({
          where: { id: booking.id },
          include: { trip: { select: { saccoId: true, vehicle: { select: { ownerId: true } } } } }
        });
        if (bookingForSplit) {
          await recordPaymentSplitLedger(tx, {
            saccoId: bookingForSplit.trip.saccoId,
            paymentId: payment.id,
            tripId: bookingForSplit.tripId,
            vehicleOwnerUserId: bookingForSplit.trip.vehicle?.ownerId,
            grossAmountMinor: amountMinor,
            currency: "KES",
            reference: c2b.TransID
          });
        }
        await recordAudit({
          actorId: null,
          action: "PAYMENT_VERIFIED",
          entity: "Payment",
          entityId: payment.id,
          metadata: {
            provider: "MPESA_C2B",
            providerEventId,
            bookingId: booking.id,
            tripId: booking.tripId,
            amountMinor
          }
        }, tx);
        return { status: "VERIFIED" as const, paymentId: payment.id };
      }, { isolationLevel: "Serializable", maxWait: 30_000, timeout: 30_000 });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        return res.json({ ResultCode: 0, ResultDesc: "Duplicate transaction already recorded" });
      }
      throw error;
    }

    if (settlement.status !== "VERIFIED") {
      console.warn("M-Pesa C2B transaction requires reconciliation", {
        providerEventId,
        bookingId: booking?.id ?? null,
        status: settlement.status
      });
      return res.json({ ResultCode: 0, ResultDesc: "Received; reconciliation required" });
    }

    if (!booking) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });

    publishSaccoEvent(booking.trip.saccoId, "payment:updated", {
      paymentId: settlement.paymentId,
      bookingId: booking.id,
      tripId: booking.tripId,
      status: "VERIFIED",
      providerRef: c2b.TransID
    }, booking.tripId);

    if (booking.passenger.phone) {
      const smsText = buildTicketSms({
        saccoName: booking.trip.sacco.name,
        bookingReference: booking.reference,
        routeOrigin: booking.trip.route.origin,
        routeDestination: booking.trip.route.destination,
        plateNumber: booking.trip.vehicle.plateNumber,
        departureTime: new Date(booking.trip.scheduledAt).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" }),
        seats: booking.seats,
        amountMinor,
        currency: "KES"
      });
      await enqueueSms({ to: booking.passenger.phone, message: smsText, dedupeKey: `ticket-sms:${settlement.paymentId}` });
    }

    res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    next(error);
  }
});

// Platform-owner view of the M-Pesa integration. Reports only which credential slots are populated
// and whether callbacks are HTTPS (never a secret value), plus an explicit no-money OAuth self-check.
export const paymentsAdminRouter: Router = Router();

paymentsAdminRouter.get("/integration", authenticate, requireRoles("CREATOR"), async (_req: AuthenticatedRequest, res, next) => {
  try {
    res.json({ data: paymentsReadiness() });
  } catch (error) {
    next(error);
  }
});

paymentsAdminRouter.post("/integration/probe", authenticate, requireRoles("CREATOR"), requireStepUp("payments.integration.probe"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const result = await probeMpesaCredentials(platformCredentials());
    await recordAudit({
      actorId: req.auth.userId,
      action: "MPESA_CREDENTIAL_PROBE",
      entity: "Integration",
      entityId: "mpesa-daraja",
      metadata: { environment: result.environment, configured: result.configured, ok: result.ok }
    });
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});
