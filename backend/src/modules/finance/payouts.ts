import type { Payout, Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { recordAudit } from "../audit/audit.js";
import { hasB2cCapability, initiateB2cDisbursement, normalizePhone } from "../payments/provider.js";
import { resolveSaccoMpesa } from "../payments/tenantMpesa.js";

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

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

/** Payout limits are calendar-day limits in East Africa Time, which has no DST. */
export function startOfPayoutDay(now: Date): Date {
  const offsetMs = 3 * 60 * 60 * 1000;
  return new Date(Math.floor((now.getTime() + offsetMs) / 86_400_000) * 86_400_000 - offsetMs);
}

export function assertPayoutAmountAllowed(amountMinor: number): void {
  if (amountMinor > env.PAYOUT_MAX_PER_TRANSACTION_MINOR) {
    throw new HttpError(422, "Payout exceeds the per-transaction limit", "PAYOUT_LIMIT_EXCEEDED", {
      limitMinor: env.PAYOUT_MAX_PER_TRANSACTION_MINOR
    });
  }
}

interface ReservedPayout {
  payout: Payout;
  created: boolean;
}

/**
 * Reserves a payout inside a transaction that locks the SACCO row. The lock
 * serialises concurrent requests so daily limits, available owner balance, and
 * idempotency are decided against committed state rather than a stale read.
 */
async function reservePayout(input: PayoutRequestInput, mode: "SIMULATED" | "LIVE", phone: string): Promise<ReservedPayout> {
  const now = new Date();
  try {
    return await prisma.$transaction(async (tx) => {
      const sacco = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Sacco" WHERE "id" = ${input.saccoId} FOR UPDATE`;
      if (sacco.length === 0) throw new HttpError(404, "SACCO not found", "SACCO_NOT_FOUND");

      const daily = await tx.payout.aggregate({
        where: {
          saccoId: input.saccoId,
          requestedAt: { gte: startOfPayoutDay(now) },
          status: { not: "FAILED" }
        },
        _sum: { amountMinor: true }
      });
      const usedMinor = daily._sum.amountMinor ?? 0;
      if (usedMinor + input.amountMinor > env.PAYOUT_DAILY_LIMIT_MINOR) {
        throw new HttpError(422, "Payout would exceed the daily limit for this SACCO", "PAYOUT_DAILY_LIMIT_EXCEEDED", {
          limitMinor: env.PAYOUT_DAILY_LIMIT_MINOR,
          usedMinor
        });
      }

      // Owner payouts are funded by the split ledger. SACCO revenue and platform
      // fees accrue there too; driver allowances are an operating expense and
      // are governed by the caps above instead.
      if (mode === "LIVE" && input.accountType === "VEHICLE_OWNER_PAYOUT") {
        const [credited, settled, inFlight] = await Promise.all([
          tx.financialLedgerEntry.aggregate({
            where: { saccoId: input.saccoId, accountType: input.accountType, payoutId: null },
            _sum: { amountMinor: true }
          }),
          tx.financialLedgerEntry.aggregate({
            where: { saccoId: input.saccoId, accountType: input.accountType, payoutId: { not: null } },
            _sum: { amountMinor: true }
          }),
          tx.payout.aggregate({
            where: {
              saccoId: input.saccoId,
              accountType: input.accountType,
              status: { in: ["PENDING", "RECONCILIATION_REQUIRED"] }
            },
            _sum: { amountMinor: true }
          })
        ]);
        const availableMinor = (credited._sum.amountMinor ?? 0) - (settled._sum.amountMinor ?? 0) - (inFlight._sum.amountMinor ?? 0);
        if (input.amountMinor > availableMinor) {
          throw new HttpError(422, "Payout exceeds the unremitted owner balance for this SACCO", "PAYOUT_INSUFFICIENT_BALANCE", {
            availableMinor
          });
        }
      }

      const payout = await tx.payout.create({
        data: {
          saccoId: input.saccoId,
          requestedById: input.actorId,
          provider: mode === "SIMULATED" ? "SIMULATED" : "MPESA_B2C",
          mode,
          accountType: input.accountType,
          phone,
          amountMinor: input.amountMinor,
          remarks: input.remarks,
          status: mode === "SIMULATED" ? "PAID" : "PENDING",
          idempotencyKey: input.idempotencyKey,
          approvalRequired: mode === "LIVE" && input.amountMinor >= env.PAYOUT_APPROVAL_THRESHOLD_MINOR,
          ...(mode === "SIMULATED"
            ? {
                providerRef: `SIM-${input.idempotencyKey}`,
                resultCode: 0,
                resultDescription: "Simulated development payout",
                completedAt: now
              }
            : {})
        }
      });
      return { payout, created: true };
    }, { maxWait: 30_000, timeout: 30_000 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const existing = await prisma.payout.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (existing) {
        if (existing.saccoId !== input.saccoId) {
          throw new HttpError(409, "Payout idempotency key is already used", "PAYOUT_IDEMPOTENCY_REUSED");
        }
        return { payout: existing, created: false };
      }
    }
    throw error;
  }
}

async function submitLivePayout(payout: Payout, actorId: string): Promise<Payout> {
  const mpesa = await resolveSaccoMpesa(payout.saccoId);
  if (!mpesa || !hasB2cCapability(mpesa.credentials)) {
    throw new HttpError(503, "M-Pesa B2C payouts are not configured for this SACCO", "PAYOUTS_NOT_CONFIGURED");
  }
  try {
    const response = await initiateB2cDisbursement(mpesa.credentials, {
      phone: payout.phone,
      amountMinor: payout.amountMinor,
      remarks: payout.remarks,
      occasion: payout.accountType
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
      actorId,
      action: "PAYOUT_REQUESTED",
      entity: "Payout",
      entityId: payout.id,
      metadata: {
        saccoId: payout.saccoId,
        amountMinor: payout.amountMinor,
        accountType: payout.accountType,
        approvalRequired: payout.approvalRequired,
        approvedById: payout.approvedById ?? null,
        conversationId: response.ConversationID ?? null
      }
    });
    return updated;
  } catch (error) {
    const description = error instanceof Error ? error.message : "Payout request failed";
    // The request may have reached the provider even though the response did not.
    // Never retry or post a ledger entry until the outcome is known.
    await prisma.payout.updateMany({
      where: { id: payout.id, status: "PENDING" },
      data: {
        status: "RECONCILIATION_REQUIRED",
        resultDescription: description.slice(0, 500),
        completedAt: new Date()
      }
    });
    await recordAudit({
      actorId,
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
  if (mode === "simulated" && env.NODE_ENV === "production") {
    throw new HttpError(503, "Simulated payouts are not available in production", "PAYOUT_MODE_INVALID");
  }
  assertPayoutAmountAllowed(input.amountMinor);
  if (mode === "live") {
    const mpesa = await resolveSaccoMpesa(input.saccoId);
    if (!mpesa || !hasB2cCapability(mpesa.credentials)) {
      throw new HttpError(503, "M-Pesa B2C payouts are not configured for this SACCO", "PAYOUTS_NOT_CONFIGURED");
    }
  }

  const phone = normalizePhone(input.phone);
  const reserved = await reservePayout(input, mode === "simulated" ? "SIMULATED" : "LIVE", phone);

  if (mode === "simulated") {
    if (reserved.created) {
      await recordAudit({
        actorId: input.actorId,
        action: "PAYOUT_SIMULATED",
        entity: "Payout",
        entityId: reserved.payout.id,
        metadata: {
          saccoId: reserved.payout.saccoId,
          amountMinor: reserved.payout.amountMinor,
          accountType: reserved.payout.accountType
        }
      });
    }
    return {
      payout: reserved.payout,
      created: reserved.created,
      message: "Simulated payout completed in development. No money moved and no ledger entry was recorded."
    };
  }

  if (reserved.payout.approvalRequired && !reserved.payout.approvedById) {
    if (reserved.created) {
      await recordAudit({
        actorId: input.actorId,
        action: "PAYOUT_APPROVAL_REQUESTED",
        entity: "Payout",
        entityId: reserved.payout.id,
        metadata: {
          saccoId: reserved.payout.saccoId,
          amountMinor: reserved.payout.amountMinor,
          accountType: reserved.payout.accountType,
          thresholdMinor: env.PAYOUT_APPROVAL_THRESHOLD_MINOR
        }
      });
    }
    return {
      payout: reserved.payout,
      created: reserved.created,
      message: "Payout requires a second administrator's approval before it is sent to M-Pesa."
    };
  }

  const payout = await submitLivePayout(reserved.payout, input.actorId);
  return {
    payout,
    created: reserved.created,
    message: "Payout accepted by M-Pesa. Settlement is pending the provider result callback."
  };
}

/**
 * Second-administrator approval for a live payout at or above the approval
 * threshold. The claim is a conditional update so two approvers cannot both
 * release the same payout, and the requester can never approve their own.
 */
export async function approvePayout(
  input: { saccoId: string; payoutId: string; actorId: string },
  submit: (payout: Payout, actorId: string) => Promise<Payout> = submitLivePayout
): Promise<Payout> {
  if (getPayoutMode() !== "live") {
    throw new HttpError(409, "Payout approval only applies to live payouts", "PAYOUTS_NOT_LIVE");
  }

  const payout = await prisma.payout.findFirst({ where: { id: input.payoutId, saccoId: input.saccoId } });
  if (!payout) throw new HttpError(404, "Payout not found", "PAYOUT_NOT_FOUND");
  if (!payout.approvalRequired) throw new HttpError(409, "Payout does not require a second approval", "PAYOUT_APPROVAL_NOT_REQUIRED");
  if (payout.status !== "PENDING") throw new HttpError(409, "Payout is already resolved", "PAYOUT_ALREADY_RESOLVED");
  if (payout.requestedById === input.actorId) {
    throw new HttpError(403, "A payout must be approved by a different administrator", "PAYOUT_SELF_APPROVAL_FORBIDDEN");
  }
  if (payout.approvedById) throw new HttpError(409, "Payout has already been approved", "PAYOUT_ALREADY_APPROVED");

  const approvedAt = new Date();
  const claimed = await prisma.payout.updateMany({
    where: {
      id: payout.id,
      status: "PENDING",
      approvalRequired: true,
      approvedById: null,
      requestedById: { not: input.actorId }
    },
    data: { approvedById: input.actorId, approvedAt }
  });
  if (claimed.count !== 1) throw new HttpError(409, "Payout has already been approved", "PAYOUT_ALREADY_APPROVED");

  await recordAudit({
    actorId: input.actorId,
    action: "PAYOUT_APPROVED",
    entity: "Payout",
    entityId: payout.id,
    metadata: {
      saccoId: payout.saccoId,
      amountMinor: payout.amountMinor,
      accountType: payout.accountType,
      requestedById: payout.requestedById ?? null
    }
  });

  return submit({ ...payout, approvedById: input.actorId, approvedAt }, input.actorId);
}

export async function settlePayoutResult(input: { parsed: ParsedB2cResult; timedOut: boolean; saccoId?: string | null }): Promise<PayoutSettlementResult> {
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

  // Callbacks carry the SACCO that owns the registered URL, so a result can never settle another
  // tenant's payout even if a provider identifier collides.
  const payout = identifiers.length
    ? await prisma.payout.findFirst({
        where: { OR: identifiers, ...(input.saccoId ? { saccoId: input.saccoId } : {}) }
      })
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
    // An unapproved payout was never submitted, so marking it PAID would post
    // money that never left the account. Resolve it as FAILED instead.
    if (input.resolution === "PAID" && payout.approvalRequired && !payout.approvedAt) {
      throw new HttpError(409, "Payout still needs a second administrator's approval", "PAYOUT_APPROVAL_REQUIRED");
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
