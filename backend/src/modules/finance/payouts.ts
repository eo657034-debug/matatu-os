import type { Payout, Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { recordAudit } from "../audit/audit.js";
import { initiateB2cDisbursement, isB2cConfigured, normalizePhone } from "../payments/provider.js";

export type PayoutMode = "disabled" | "simulated" | "live";
export type PayoutOutcome = "PAID" | "FAILED" | "RECONCILIATION_REQUIRED";

export interface ParsedB2cResult {
  resultCode: number;
  resultDescription: string;
  transactionId?: string;
  conversationId?: string;
  originatorConversationId?: string;
  amountMinor?: number;
}

export interface PayoutRequestInput {
  saccoId: string;
  actorId: string;
  phone: string;
  amountMinor: number;
  remarks: string;
  accountType: "VEHICLE_OWNER_PAYOUT" | "DRIVER_DAILY_ALLOWANCE";
  idempotencyKey: string;
}

export interface PayoutRequestResult {
  payout: Payout;
  created: boolean;
  message: string;
}

export interface PayoutSettlementResult {
  status: PayoutOutcome | "DUPLICATE" | "UNMATCHED";
  payoutId?: string;
}

export function getPayoutMode(): PayoutMode {
  return env.PAYOUT_MODE;
}

export function parseB2cResult(body: unknown): ParsedB2cResult | null {
  const result = (body as { Result?: unknown } | null)?.Result;
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  const resultCode = typeof record.ResultCode === "number" ? record.ResultCode : Number(record.ResultCode);
  if (!Number.isInteger(resultCode)) return null;

  const parameters = Array.isArray((record.ResultParameters as { ResultParameter?: unknown } | undefined)?.ResultParameter)
    ? (record.ResultParameters as { ResultParameter: unknown[] }).ResultParameter
    : [];
  const values = new Map<string, unknown>();
  for (const parameter of parameters) {
    if (parameter && typeof parameter === "object") {
      const { Key, Value } = parameter as { Key?: unknown; Value?: unknown };
      if (typeof Key === "string") values.set(Key, Value);
    }
  }

  const amountValue = values.get("TransactionAmount");
  const amountKes = typeof amountValue === "number" ? amountValue : Number(amountValue);

  return {
    resultCode,
    resultDescription: typeof record.ResultDesc === "string" ? record.ResultDesc.slice(0, 500) : "No result description",
    ...(typeof record.TransactionID === "string" && record.TransactionID ? { transactionId: record.TransactionID } : {}),
    ...(typeof record.ConversationID === "string" && record.ConversationID ? { conversationId: record.ConversationID } : {}),
    ...(typeof record.OriginatorConversationID === "string" && record.OriginatorConversationID ? { originatorConversationId: record.OriginatorConversationID } : {}),
    ...(Number.isFinite(amountKes) ? { amountMinor: Math.round(amountKes * 100) } : {})
  };
}

export function classifyB2cResult(input: {
  resultCode: number;
  expectedAmountMinor: number;
  receivedAmountMinor?: number;
  timedOut: boolean;
}): PayoutOutcome {
  if (input.timedOut) return "RECONCILIATION_REQUIRED";
  if (input.resultCode !== 0) return "FAILED";
  if (input.receivedAmountMinor === undefined || input.receivedAmountMinor !== input.expectedAmountMinor) {
    return "RECONCILIATION_REQUIRED";
  }
  return "PAID";
}

function payoutReference(parsed: ParsedB2cResult, payout: Payout): string {
  return `PAYOUT-${parsed.transactionId ?? payout.providerRef ?? payout.id}`;
}

async function postPayoutLedgerEntry(tx: Prisma.TransactionClient, payout: Payout, reference: string): Promise<void> {
  const existing = await tx.financialLedgerEntry.findUnique({ where: { payoutId: payout.id }, select: { id: true } });
  if (existing) return;
  await tx.financialLedgerEntry.create({
    data: {
      saccoId: payout.saccoId,
      payoutId: payout.id,
      accountType: payout.accountType,
      amountMinor: payout.amountMinor,
      currency: payout.currency,
      reference
    }
  });
}

export async function createPayout(input: PayoutRequestInput): Promise<PayoutRequestResult> {
  const existing = await prisma.payout.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) {
    if (existing.saccoId !== input.saccoId) {
      throw new HttpError(409, "Payout idempotency key is already used", "PAYOUT_IDEMPOTENCY_REUSED");
    }
    return { payout: existing, created: false, message: `Payout already recorded with status ${existing.status}.` };
  }

  const mode = getPayoutMode();
  if (mode === "disabled") {
    throw new HttpError(503, "M-Pesa payouts are disabled. Set PAYOUT_MODE to enable them.", "PAYOUTS_DISABLED");
  }

  const phone = normalizePhone(input.phone);

  if (mode === "simulated") {
    if (env.NODE_ENV === "production") {
      throw new HttpError(503, "Simulated payouts are not available in production", "PAYOUT_MODE_INVALID");
    }
    const payout = await prisma.payout.create({
      data: {
        saccoId: input.saccoId,
        requestedById: input.actorId,
        provider: "SIMULATED",
        mode: "SIMULATED",
        accountType: input.accountType,
        phone,
        amountMinor: input.amountMinor,
        remarks: input.remarks,
        status: "PAID",
        idempotencyKey: input.idempotencyKey,
        providerRef: `SIM-${input.idempotencyKey}`,
        resultCode: 0,
        resultDescription: "Simulated development payout",
        completedAt: new Date()
      }
    });
    await recordAudit({
      actorId: input.actorId,
      action: "PAYOUT_SIMULATED",
      entity: "Payout",
      entityId: payout.id,
      metadata: { saccoId: payout.saccoId, amountMinor: payout.amountMinor, accountType: payout.accountType }
    });
    return {
      payout,
      created: true,
      message: "Simulated payout completed in development. No money moved and no ledger entry was recorded."
    };
  }

  if (!isB2cConfigured()) {
    throw new HttpError(503, "M-Pesa B2C payouts are not configured", "PAYOUTS_NOT_CONFIGURED");
  }

  const payout = await prisma.payout.create({
    data: {
      saccoId: input.saccoId,
      requestedById: input.actorId,
      provider: "MPESA_B2C",
      mode: "LIVE",
      accountType: input.accountType,
      phone,
      amountMinor: input.amountMinor,
      remarks: input.remarks,
      status: "PENDING",
      idempotencyKey: input.idempotencyKey
    }
  });

  try {
    const response = await initiateB2cDisbursement({
      phone: input.phone,
      amountMinor: input.amountMinor,
      remarks: input.remarks,
      occasion: input.accountType
    });
    const updated = await prisma.payout.update({
      where: { id: payout.id },
      data: {
        ...(response.ConversationID ? { conversationId: response.ConversationID } : {}),
        ...(response.OriginatorConversationID ? { originatorConversationId: response.OriginatorConversationID } : {}),
        resultCode: 0,
        resultDescription: (response.ResponseDescription ?? "Accepted by M-Pesa").slice(0, 500)
      }
    });
    await recordAudit({
      actorId: input.actorId,
      action: "PAYOUT_REQUESTED",
      entity: "Payout",
      entityId: payout.id,
      metadata: {
        saccoId: payout.saccoId,
        amountMinor: payout.amountMinor,
        accountType: payout.accountType,
        conversationId: response.ConversationID ?? null
      }
    });
    return {
      payout: updated,
      created: true,
      message: "Payout accepted by M-Pesa. Settlement is pending the provider result callback."
    };
  } catch (error) {
    const description = error instanceof Error ? error.message : "Payout request failed";
    // The request may have reached the provider even though the response did not.
    // Never retry or post a ledger entry until the outcome is known.
    await prisma.payout.update({
      where: { id: payout.id },
      data: {
        status: "RECONCILIATION_REQUIRED",
        resultDescription: description.slice(0, 500),
        completedAt: new Date()
      }
    });
    await recordAudit({
      actorId: input.actorId,
      action: "PAYOUT_REQUEST_UNKNOWN",
      entity: "Payout",
      entityId: payout.id,
      metadata: { saccoId: payout.saccoId, amountMinor: payout.amountMinor, error: description }
    });
    throw new HttpError(502, "Payout submission outcome is unknown. Reconcile with M-Pesa before retrying.", "PAYOUT_SUBMISSION_UNKNOWN", {
      payoutId: payout.id
    });
  }
}

export async function settlePayoutResult(input: { parsed: ParsedB2cResult; timedOut: boolean }): Promise<PayoutSettlementResult> {
  const { parsed, timedOut } = input;
  const identifiers = [
    ...(parsed.conversationId ? [{ conversationId: parsed.conversationId }] : []),
    ...(parsed.originatorConversationId ? [{ originatorConversationId: parsed.originatorConversationId }] : [])
  ];
  const providerEventId = `b2c:${parsed.transactionId ?? parsed.conversationId ?? parsed.originatorConversationId ?? "unknown"}`;
  const eventPayload = {
    transactionId: parsed.transactionId ?? null,
    conversationId: parsed.conversationId ?? null,
    originatorConversationId: parsed.originatorConversationId ?? null,
    resultCode: parsed.resultCode,
    resultDescription: parsed.resultDescription,
    amountMinor: parsed.amountMinor ?? null,
    timedOut
  };

  const payout = identifiers.length
    ? await prisma.payout.findFirst({ where: { OR: identifiers } })
    : null;

  if (!payout) {
    await prisma.paymentEvent.upsert({
      where: { providerEventId },
      create: { provider: "MPESA_B2C", providerEventId, eventType: "UNMATCHED_REFERENCE", payload: eventPayload },
      update: {}
    });
    return { status: "UNMATCHED" };
  }

  if (payout.status !== "PENDING") {
    return { status: "DUPLICATE", payoutId: payout.id };
  }

  const outcome = classifyB2cResult({
    resultCode: parsed.resultCode,
    expectedAmountMinor: payout.amountMinor,
    ...(parsed.amountMinor !== undefined ? { receivedAmountMinor: parsed.amountMinor } : {}),
    timedOut
  });

  return prisma.$transaction(async (tx) => {
    const claimed = await tx.payout.updateMany({
      where: { id: payout.id, status: "PENDING" },
      data: {
        status: outcome,
        resultCode: parsed.resultCode,
        resultDescription: parsed.resultDescription,
        ...(parsed.transactionId ? { providerRef: parsed.transactionId } : {}),
        ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
        ...(parsed.originatorConversationId ? { originatorConversationId: parsed.originatorConversationId } : {}),
        completedAt: new Date()
      }
    });
    if (claimed.count !== 1) return { status: "DUPLICATE" as const, payoutId: payout.id };

    await tx.paymentEvent.upsert({
      where: { providerEventId },
      create: {
        provider: "MPESA_B2C",
        providerEventId,
        eventType: outcome,
        payload: eventPayload
      },
      update: { eventType: outcome }
    });

    if (outcome === "PAID") {
      await postPayoutLedgerEntry(tx, payout, payoutReference(parsed, payout));
    }

    await recordAudit({
      actorId: null,
      action: `PAYOUT_${outcome}`,
      entity: "Payout",
      entityId: payout.id,
      metadata: {
        saccoId: payout.saccoId,
        amountMinor: payout.amountMinor,
        providerEventId,
        timedOut
      }
    }, tx);

    return { status: outcome, payoutId: payout.id };
  });
}

export async function reconcilePayout(input: {
  saccoId: string;
  payoutId: string;
  resolution: "PAID" | "FAILED";
  note: string;
  actorId: string;
}): Promise<Payout> {
  return prisma.$transaction(async (tx) => {
    const payout = await tx.payout.findFirst({ where: { id: input.payoutId, saccoId: input.saccoId } });
    if (!payout) throw new HttpError(404, "Payout not found", "PAYOUT_NOT_FOUND");

    if (payout.status === input.resolution) return payout;
    if (payout.status === "PAID" || payout.status === "FAILED") {
      throw new HttpError(409, "Payout is already resolved with a different outcome", "PAYOUT_ALREADY_RESOLVED");
    }

    const updated = await tx.payout.update({
      where: { id: payout.id },
      data: {
        status: input.resolution,
        resultDescription: `Operator reconciliation: ${input.note}`.slice(0, 500),
        completedAt: new Date()
      }
    });

    if (input.resolution === "PAID") {
      await postPayoutLedgerEntry(tx, updated, `PAYOUT-RECONCILED-${updated.id}`);
    }

    await recordAudit({
      actorId: input.actorId,
      action: "PAYOUT_RECONCILED",
      entity: "Payout",
      entityId: updated.id,
      metadata: {
        saccoId: updated.saccoId,
        amountMinor: updated.amountMinor,
        resolution: input.resolution,
        note: input.note
      }
    }, tx);

    return updated;
  });
}
