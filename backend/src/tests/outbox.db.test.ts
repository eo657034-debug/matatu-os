/**
 * Database-backed SMS outbox tests.
 * Rows use the `itest-outbox-` dedupe prefix and are removed after the run.
 * Skipped automatically when PostgreSQL is unreachable or the local queue
 * already holds messages that belong to a running deployment.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../db/prisma.js";
import { decryptField } from "../security/fieldCrypto.js";
import { OUTBOX_BACKOFF_MS, enqueueSms, processOutbox } from "../jobs/outbox.js";
import { renderMetrics } from "../observability/metrics.js";

const prefix = `itest-outbox-${randomUUID().slice(0, 8)}`;
let dbAvailable = false;

async function outboxRow(dedupeKey: string) {
  return prisma.outboxMessage.findUnique({ where: { dedupeKey } });
}

async function pendingCount() {
  return prisma.outboxMessage.count({ where: { status: "PENDING" } });
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    console.log("# Outbox integration tests skipped: database unavailable");
    return;
  }

  // processOutbox drains the real queue, so never run these tests against a
  // database that has undelivered messages from an actual deployment.
  const foreign = await prisma.outboxMessage.count({
    where: { status: "PENDING", NOT: { dedupeKey: { startsWith: prefix } } }
  });
  if (foreign > 0) {
    console.log(`# Outbox integration tests skipped: ${foreign} production SMS message(s) are pending`);
    return;
  }
  dbAvailable = true;
});

after(async () => {
  if (!dbAvailable) {
    await prisma.$disconnect();
    return;
  }
  await prisma.outboxMessage.deleteMany({ where: { dedupeKey: { startsWith: prefix } } });
  await prisma.$disconnect();
});

test("enqueue stores recipient and body encrypted and dedupes by key", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const token = "ABCD-EFGH-JKMN-PQRS";
  const first = await enqueueSms({ to: "0712 345 678", message: `Invite ${token}`, dedupeKey: `${prefix}-invite` });
  assert.equal(first.queued, true);

  const [raw] = await prisma.$queryRaw<Array<{ recipientEnc: string; payloadEnc: string }>>`
    SELECT "recipientEnc", "payloadEnc" FROM "OutboxMessage" WHERE "dedupeKey" = ${`${prefix}-invite`}
  `;
  assert.ok(raw);
  assert.ok(raw.recipientEnc.startsWith("v1:"));
  assert.ok(raw.payloadEnc.startsWith("v1:"));
  assert.ok(!raw.recipientEnc.includes("254712345678"));
  assert.ok(!raw.payloadEnc.includes(token));
  assert.equal(decryptField(raw.recipientEnc, "outbox:recipient"), "254712345678");
  assert.equal(decryptField(raw.payloadEnc, "outbox:payload"), `Invite ${token}`);

  const duplicate = await enqueueSms({ to: "0712345678", message: "second", dedupeKey: `${prefix}-invite` });
  assert.equal(duplicate.queued, false);
  assert.equal(duplicate.duplicate, true);

  await prisma.outboxMessage.deleteMany({ where: { dedupeKey: `${prefix}-invite` } });
});

test("enqueue rejects an invalid number without throwing", async () => {
  const result = await enqueueSms({ to: "0700", message: "nowhere", dedupeKey: `${prefix}-bad` });
  assert.equal(result.queued, false);
});

test("worker delivers queued SMS, marks it sent, and does not reclaim it", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const key = `${prefix}-ticket`;
  assert.equal(await pendingCount(), 0, "tests must start with an empty pending queue");
  await enqueueSms({ to: "0712345678", message: "Ticket MAT-1", dedupeKey: key });

  const delivered: Array<{ to: string; message: string }> = [];
  const result = await processOutbox({
    limit: 5,
    send: async (to, message) => {
      delivered.push({ to, message });
      return { success: true, recipient: `+${to}`, status: "Success" };
    }
  });

  assert.equal(result.sent, 1);
  assert.deepEqual(delivered, [{ to: "254712345678", message: "Ticket MAT-1" }]);

  const row = await outboxRow(key);
  assert.equal(row?.status, "SENT");
  assert.equal(row?.attempts, 1);
  assert.ok(row?.sentAt);
  assert.equal(row?.lastError, null);

  const again = await processOutbox({ limit: 5, send: async () => ({ success: true, recipient: "", status: "Success" }) });
  assert.equal(again.claimed, 0);

  assert.match(renderMetrics(), /matatu_outbox_pending \d+/);
  assert.match(renderMetrics(), /matatu_outbox_oldest_pending_seconds \d+/);
});

test("failed sends back off, retry, and fail safe without storing message content", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const key = `${prefix}-retry`;
  const secret = "Secret code 9988";
  assert.equal(await pendingCount(), 0, "tests must start with an empty pending queue");
  await enqueueSms({ to: "0712345678", message: secret, dedupeKey: key });
  const failedSend = async () => ({ success: false, recipient: "", status: "HTTP_ERROR_503" });
  const firstAttemptAt = new Date();

  const first = await processOutbox({ limit: 1, now: firstAttemptAt, send: failedSend, maxAttempts: 2 });
  assert.equal(first.retried, 1);

  let row = await outboxRow(key);
  assert.equal(row?.status, "PENDING");
  assert.equal(row?.attempts, 1);
  assert.equal(row?.lastError, "HTTP_ERROR_503");
  assert.equal(row!.nextAttemptAt.getTime() - firstAttemptAt.getTime(), OUTBOX_BACKOFF_MS[0]);
  assert.ok(!JSON.stringify(row).includes(secret));

  const notDue = await processOutbox({ limit: 1, now: firstAttemptAt, send: failedSend, maxAttempts: 2 });
  assert.equal(notDue.claimed, 0);

  const second = await processOutbox({ limit: 1, now: row!.nextAttemptAt, send: failedSend, maxAttempts: 2 });
  assert.equal(second.failed, 1);

  row = await outboxRow(key);
  assert.equal(row?.status, "FAILED");
  assert.equal(row?.attempts, 2);
  assert.equal(row?.lastError, "HTTP_ERROR_503");
  assert.ok(!JSON.stringify(row).includes(secret));
  assert.ok(!JSON.stringify(row).includes("254712345678"));
});

test("a throwing provider is treated as a retryable failure", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const key = `${prefix}-throw`;
  await enqueueSms({ to: "0712345678", message: "timeout probe", dedupeKey: key });

  const result = await processOutbox({
    limit: 1,
    send: async () => {
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    }
  });
  assert.equal(result.retried, 1);

  const row = await outboxRow(key);
  assert.equal(row?.status, "PENDING");
  assert.equal(row?.lastError, "TimeoutError");
});
