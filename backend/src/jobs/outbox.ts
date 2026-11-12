import { prisma } from "../db/prisma.js";
import { decryptField, encryptField } from "../security/fieldCrypto.js";
import { isSmsConfigured, sendSms, type SmsSendResult } from "../modules/notifications/sms.js";
import { outboxOldestPendingSeconds, outboxPending, outboxSmsTotal } from "../observability/metrics.js";

/**
 * Durable outbound SMS queue. A message is written with its recipient and body
 * encrypted before the request that produced it returns, then a worker claims
 * rows with SELECT ... FOR UPDATE SKIP LOCKED and retries with backoff. A crash
 * between claim and delivery re-delivers the message (at-least-once), but a
 * 60-second lease keeps a healthy worker from double-claiming its own rows.
 *
 * Nothing here ever logs a phone number or a message body: invite codes travel
 * through this queue, so the only diagnostic allowed is a provider status code.
 */

export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_LEASE_MS = 60_000;
export const OUTBOX_BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000] as const;
export const OUTBOX_DEFAULT_BATCH = 20;

export interface EnqueueSmsInput {
  to: string;
  message: string;
  dedupeKey?: string;
}

export interface EnqueueSmsResult {
  queued: boolean;
  id?: string;
  duplicate?: boolean;
}

interface OutboxClaimRow {
  id: string;
  attempts: number;
  recipientEnc: string;
  payloadEnc: string;
}

export interface ProcessOutboxOptions {
  limit?: number;
  now?: Date;
  /** Injectable for tests; defaults to the SMS provider. */
  send?: (to: string, message: string) => Promise<SmsSendResult>;
  maxAttempts?: number;
}

export interface ProcessOutboxResult {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  skipped: boolean;
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return "OUTBOX_ERROR";
}

function safeErrorCode(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_:.-]/g, "").slice(0, 64);
  return cleaned || "UNKNOWN";
}

function backoffFor(attempts: number): number {
  const index = Math.min(Math.max(attempts - 1, 0), OUTBOX_BACKOFF_MS.length - 1);
  return OUTBOX_BACKOFF_MS[index]!;
}

function normalizeRecipient(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("0")) return `254${digits.slice(1)}`;
  if (digits.startsWith("254") && digits.length === 12) return digits;
  return null;
}

export async function enqueueSms(input: EnqueueSmsInput): Promise<EnqueueSmsResult> {
  const recipient = normalizeRecipient(input.to);
  if (!recipient) {
    console.error("[Outbox] SMS not queued: recipient is not a valid Kenyan mobile number.");
    return { queued: false };
  }

  try {
    const created = await prisma.outboxMessage.create({
      data: {
        kind: "SMS",
        dedupeKey: input.dedupeKey ?? null,
        recipientEnc: encryptField(recipient, "outbox:recipient"),
        payloadEnc: encryptField(input.message, "outbox:payload"),
        // Stamp from the app clock so the worker's due comparison uses one clock
        // instead of racing the database server's millisecond.
        nextAttemptAt: new Date()
      },
      select: { id: true }
    });
    return { queued: true, id: created.id };
  } catch (error) {
    if (errorCode(error) === "P2002") return { queued: false, duplicate: true };
    // Queueing must never break the request that produced the message.
    console.error(`[Outbox] SMS not queued (${safeErrorCode(errorCode(error))}).`);
    return { queued: false };
  }
}

async function claimBatch(limit: number, now: Date): Promise<OutboxClaimRow[]> {
  // Raw queries receive a Date as a session-local timestamp string, while Prisma
  // stores UTC wall-clock values. Bind ISO UTC text and cast explicitly so a
  // non-UTC database session cannot shift the due/lease comparison by hours.
  const nowIso = now.toISOString();
  const leaseIso = new Date(now.getTime() + OUTBOX_LEASE_MS).toISOString();
  return prisma.$transaction(async (tx) => {
    return tx.$queryRaw<OutboxClaimRow[]>`
      WITH claimed AS (
        SELECT id
        FROM "OutboxMessage"
        WHERE status = 'PENDING'::"OutboxStatus" AND "nextAttemptAt" <= ${nowIso}::timestamp
        ORDER BY "nextAttemptAt" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "OutboxMessage" AS m
      SET attempts = m.attempts + 1,
          "nextAttemptAt" = ${leaseIso}::timestamp,
          "updatedAt" = ${nowIso}::timestamp
      FROM claimed
      WHERE m.id = claimed.id
      RETURNING m.id, m.attempts, m."recipientEnc", m."payloadEnc"
    `;
  });
}

export async function processOutbox(options: ProcessOutboxOptions = {}): Promise<ProcessOutboxResult> {
  const limit = options.limit ?? OUTBOX_DEFAULT_BATCH;
  const now = options.now ?? new Date();
  const maxAttempts = options.maxAttempts ?? OUTBOX_MAX_ATTEMPTS;
  const send = options.send ?? (isSmsConfigured() ? sendSms : undefined);

  if (!send) {
    // Leave messages queued rather than burning attempts while the provider is
    // unconfigured; the backlog gauge is the signal to fix configuration.
    await refreshOutboxMetrics(now);
    return { claimed: 0, sent: 0, retried: 0, failed: 0, skipped: true };
  }

  const rows = await claimBatch(limit, now);
  let sent = 0;
  let retried = 0;
  let failed = 0;

  for (const row of rows) {
    let result: SmsSendResult;
    try {
      const to = decryptField(row.recipientEnc, "outbox:recipient");
      const message = decryptField(row.payloadEnc, "outbox:payload");
      result = await send(to, message);
    } catch (error) {
      result = { success: false, recipient: "", status: errorCode(error) };
    }

    if (result.success) {
      await prisma.outboxMessage.update({
        where: { id: row.id },
        data: { status: "SENT", sentAt: now, lastError: null }
      });
      outboxSmsTotal.inc({ outcome: "sent" });
      sent += 1;
      continue;
    }

    const code = safeErrorCode(result.status);
    if (row.attempts >= maxAttempts) {
      await prisma.outboxMessage.update({
        where: { id: row.id },
        data: { status: "FAILED", lastError: code }
      });
      outboxSmsTotal.inc({ outcome: "failed" });
      failed += 1;
      continue;
    }

    await prisma.outboxMessage.update({
      where: { id: row.id },
      data: { lastError: code, nextAttemptAt: new Date(now.getTime() + backoffFor(row.attempts)) }
    });
    outboxSmsTotal.inc({ outcome: "retried" });
    retried += 1;
  }

  if (rows.length > 0) {
    console.log(`[Outbox] Claimed ${rows.length} SMS message(s): ${sent} sent, ${retried} retried, ${failed} failed.`);
  }
  await refreshOutboxMetrics(now);
  return { claimed: rows.length, sent, retried, failed, skipped: false };
}

export async function refreshOutboxMetrics(now = new Date()): Promise<void> {
  try {
    const [summary] = await prisma.$queryRaw<Array<{ pending: bigint; oldest: Date | null }>>`
      SELECT COUNT(*)::bigint AS pending, MIN("createdAt") AS oldest
      FROM "OutboxMessage"
      WHERE status = 'PENDING'::"OutboxStatus"
    `;
    outboxPending.set(Number(summary?.pending ?? 0n));
    const oldestSeconds = summary?.oldest
      ? Math.max(0, Math.round((now.getTime() - summary.oldest.getTime()) / 1000))
      : 0;
    outboxOldestPendingSeconds.set(oldestSeconds);
  } catch {
    // A metrics refresh must never break a scrape or the worker loop.
  }
}

let workerInterval: NodeJS.Timeout | undefined;
let sweeping = false;

export function startOutboxWorker(intervalMs = 10_000) {
  if (workerInterval) return;

  const tick = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      // Drain up to five batches per tick so a burst does not wait a full interval.
      for (let batch = 0; batch < 5; batch += 1) {
        const result = await processOutbox({ limit: OUTBOX_DEFAULT_BATCH });
        if (result.skipped || result.claimed < OUTBOX_DEFAULT_BATCH) break;
      }
    } catch (error) {
      console.error(`[OutboxWorker] Sweep failed (${safeErrorCode(errorCode(error))}).`);
    } finally {
      sweeping = false;
    }
  };

  void tick();
  workerInterval = setInterval(() => void tick(), intervalMs);
  workerInterval.unref?.();
}

export function stopOutboxWorker() {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = undefined;
  }
}
