/**
 * Assistant policy tests: redaction, per-role tool exposure, the confirmation
 * gate, and the internal executor's path allow-list. The database-backed cases
 * use `itest-assistant-` rows and skip themselves when PostgreSQL is unreachable.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { redactJson, redactText } from "./redact.js";
import { findTool, toolsForRole } from "./tools.js";
import { callInternal } from "./execute.js";
import { cancelAction, confirmAction, assertAssistantAccess, type AssistantContext } from "./engine.js";

test("redaction hides phones, emails and long secrets but keeps short references", () => {
  assert.equal(redactText("Call 0712345678 now"), "Call [phone ending 78] now");
  assert.equal(redactText("+254712345678 works"), "[phone ending 78] works");
  assert.equal(redactText("mail jane.doe@example.co.ke"), "mail [email ending oe]");
  assert.equal(redactText("ticket MAT-8FA2-11 is fine"), "ticket MAT-8FA2-11 is fine");

  const token = "a".repeat(48);
  assert.equal(redactText(token), "[secret hidden]");
});

test("tool output keeps location near the vehicle, not the person", () => {
  const output = redactJson({ latitude: -1.23456789, longitude: 36.8219451, nested: { phone: "0722000111" } });
  assert.match(output, /-1\.235/);
  assert.match(output, /36\.822/);
  assert.match(output, /\[phone ending 11\]/);
  assert.doesNotMatch(output, /0722000111/);
});

test("large tool output is capped before it reaches the model", () => {
  const output = redactJson({ rows: Array.from({ length: 120 }, (_, index) => ({ index })) });
  const rows = JSON.parse(output) as { rows: Array<{ index: number }> };
  assert.equal(rows.rows.length, 40);
});

test("each role only sees the tools its own routes would allow", () => {
  const names = (role: string) => toolsForRole(role).map((def) => def.name).sort();

  const passenger = names("PASSENGER");
  assert.deepEqual(passenger, ["create_booking", "fare_quote", "my_tickets", "request_refund", "search_trips"]);

  const conductor = names("CONDUCTOR");
  assert.ok(conductor.includes("list_trips"));
  assert.ok(conductor.includes("report_incident"));
  assert.ok(!conductor.includes("set_trip_status"), "the trip status route does not accept conductors");
  assert.ok(!conductor.includes("disburse_payout"));

  const admin = names("SACCO_ADMIN");
  assert.ok(admin.includes("disburse_payout"));
  assert.ok(admin.includes("approve_payout"));
  assert.ok(!admin.includes("platform_overview"), "platform overview is creator-only");

  const creator = names("CREATOR");
  assert.ok(creator.includes("platform_overview"));
  assert.ok(creator.includes("disburse_payout"));
  assert.ok(!creator.includes("create_booking"), "passenger tools stay with passengers");
});

test("money and destructive tools are confirm-gated and carry their step-up scope", () => {
  for (const name of ["disburse_payout", "approve_payout"]) {
    const def = findTool(name);
    assert.ok(def, `${name} exists`);
    assert.equal(def.risk, "confirm");
    assert.equal(def.scope, "finance.disburse");
  }
  for (const name of ["cancel_trip", "request_refund"]) {
    assert.equal(findTool(name)?.risk, "confirm");
  }
  for (const name of ["create_booking", "set_trip_status", "report_incident"]) {
    assert.equal(findTool(name)?.risk, "write");
  }
});

test("tool schemas reject malformed money and booking input", () => {
  const disburse = findTool("disburse_payout");
  assert.ok(disburse);
  assert.equal(disburse.schema.safeParse({ phone: "123", amountMinor: -5, remarks: "x", accountType: "NOPE" }).success, false);
  assert.equal(disburse.schema.safeParse({ phone: "0712345678", amountMinor: 150000, remarks: "Fuel", accountType: "DRIVER_DAILY_ALLOWANCE" }).success, true);

  const booking = findTool("create_booking");
  assert.ok(booking);
  assert.equal(booking.schema.safeParse({ tripId: "abc", fromStageId: "stage-one", toStageId: "stage-two", seats: 99 }).success, false);
});

test("a server idempotency key reaches the booking and payout routes", () => {
  const booking = findTool("create_booking");
  const payout = findTool("disburse_payout");
  assert.ok(booking && payout);
  const bookingCall = booking.request(
    { tripId: "trip-123456", fromStageId: "stage-one", toStageId: "stage-two", seats: 2, idempotencyKey: "k".repeat(24) },
    { role: "PASSENGER", saccoId: "sacco-123456" }
  );
  assert.equal((bookingCall.body as { idempotencyKey?: string }).idempotencyKey, "k".repeat(24));

  const payoutCall = payout.request(
    { phone: "0712345678", amountMinor: 5000, remarks: "Allowance", accountType: "DRIVER_DAILY_ALLOWANCE", idempotencyKey: "p".repeat(24) },
    { role: "SACCO_ADMIN", saccoId: "sacco-123456" }
  );
  assert.equal((payoutCall.body as { idempotencyKey?: string }).idempotencyKey, "p".repeat(24));
});

test("the internal executor refuses assistant and traversal paths before any network call", async () => {
  await assert.rejects(callInternal({ method: "POST", path: "/api/v1/assistant/chat" }, "token"), /unsafe tool path/);
  await assert.rejects(callInternal({ method: "GET", path: "/api/v1/saccos/../../etc/passwd" }, "token"), /unsafe tool path/);
  await assert.rejects(callInternal({ method: "GET", path: "http://evil.example/api/v1/saccos" }, "token"), /unsafe tool path/);
});

let dbAvailable = false;
const prefix = `itest-assistant-${randomUUID().slice(0, 8)}`;
const userIds: string[] = [];
const actionIds: string[] = [];

function ctxFor(userId: string): AssistantContext {
  return { userId, role: "SACCO_ADMIN", saccoId: `${prefix}-sacco`, token: "unused-in-guard-tests" };
}

function expectHttpError(error: unknown, status: number, code: string) {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  assert.equal(error.statusCode, status);
  assert.equal(error.code, code);
}

async function createAction(options: { userId: string; status?: string; expiresAt?: Date }) {
  const action = await prisma.assistantAction.create({
    data: {
      userId: options.userId,
      saccoId: `${prefix}-sacco`,
      tool: "cancel_trip",
      risk: "confirm",
      summary: "Cancel trip trip-123456",
      input: { tripId: "trip-123456" },
      status: options.status ?? "PENDING",
      expiresAt: options.expiresAt ?? new Date(Date.now() + 10 * 60 * 1000)
    }
  });
  actionIds.push(action.id);
  return action;
}

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.log("# Assistant action tests skipped: database unavailable");
    return;
  }
  const { hashPassword } = await import("../auth/passwords.js");
  const passwordHash = await hashPassword("Assistant-Test-Passw0rd!");
  for (const suffix of ["owner", "other"]) {
    const user = await prisma.user.create({
      data: { id: `${prefix}-${suffix}`, phone: `+2547993${randomUUID().replace(/\D/g, "").slice(0, 5)}`, displayName: `Assistant ${suffix}`, role: "SACCO_ADMIN", passwordHash }
    });
    userIds.push(user.id);
  }
});

after(async () => {
  if (!dbAvailable) { await prisma.$disconnect(); return; }
  try {
    if (actionIds.length > 0) {
      await prisma.auditEvent.deleteMany({ where: { entity: "AssistantAction", entityId: { in: actionIds } } });
      await prisma.assistantAction.deleteMany({ where: { id: { in: actionIds } } });
    }
    if (userIds.length > 0) {
      await prisma.assistantMessage.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  } finally {
    await prisma.$disconnect();
  }
});

test("another operator cannot confirm or cancel someone else's action", async () => {
  if (!dbAvailable) return;
  const action = await createAction({ userId: `${prefix}-owner` });
  await assert.rejects(confirmAction(ctxFor(`${prefix}-other`), action.id), (error) => (expectHttpError(error, 404, "ASSISTANT_ACTION_NOT_FOUND"), true));
  await assert.rejects(cancelAction(ctxFor(`${prefix}-other`), action.id), (error) => (expectHttpError(error, 404, "ASSISTANT_ACTION_NOT_FOUND"), true));
  assert.equal((await prisma.assistantAction.findUnique({ where: { id: action.id } }))?.status, "PENDING");
});

test("expired and already-handled cards cannot run", async () => {
  if (!dbAvailable) return;
  const expired = await createAction({ userId: `${prefix}-owner`, expiresAt: new Date(Date.now() - 1000) });
  await assert.rejects(confirmAction(ctxFor(`${prefix}-owner`), expired.id), (error) => (expectHttpError(error, 410, "ASSISTANT_ACTION_EXPIRED"), true));

  const handled = await createAction({ userId: `${prefix}-owner`, status: "CONFIRMED" });
  await assert.rejects(confirmAction(ctxFor(`${prefix}-owner`), handled.id), (error) => (expectHttpError(error, 409, "ASSISTANT_ACTION_HANDLED"), true));
});

test("cancelling a card is single-use and audited", async () => {
  if (!dbAvailable) return;
  const action = await createAction({ userId: `${prefix}-owner` });
  const result = await cancelAction(ctxFor(`${prefix}-owner`), action.id);
  assert.equal(result.status, "CANCELLED");
  const audit = await prisma.auditEvent.findFirst({ where: { entity: "AssistantAction", entityId: action.id, action: "ASSISTANT_ACTION_CANCELLED" } });
  assert.ok(audit, "cancellation is recorded");
  await assert.rejects(cancelAction(ctxFor(`${prefix}-owner`), action.id), (error) => (expectHttpError(error, 409, "ASSISTANT_ACTION_HANDLED"), true));
});

test("passengers and the creator are not fenced by SACCO membership; staff are", async () => {
  if (!dbAvailable) return;
  await assertAssistantAccess({ userId: `${prefix}-owner`, role: "PASSENGER", saccoId: `${prefix}-sacco`, token: "t" });
  await assertAssistantAccess({ userId: `${prefix}-owner`, role: "CREATOR", saccoId: `${prefix}-sacco`, token: "t" });
  await assert.rejects(
    assertAssistantAccess({ userId: `${prefix}-owner`, role: "DISPATCHER", saccoId: `${prefix}-sacco`, token: "t" }),
    (error) => (expectHttpError(error, 403, "SACCO_ACCESS_DENIED"), true)
  );
});

test("an interrupted confirmation is not silently re-runnable", async () => {
  if (!dbAvailable) return;
  const action = await createAction({ userId: `${prefix}-owner`, status: "CONFIRMING" });
  const stale = new Date(Date.now() - 2 * 60 * 1000).toISOString().slice(0, 23).replace("T", " ");
  await prisma.$executeRaw`UPDATE "AssistantAction" SET "claimedAt" = ${stale}::timestamp WHERE id = ${action.id}`;

  await assert.rejects(confirmAction(ctxFor(`${prefix}-owner`), action.id), (error) => (expectHttpError(error, 409, "ASSISTANT_ACTION_INTERRUPTED"), true));
  const row = await prisma.assistantAction.findUnique({ where: { id: action.id } });
  assert.equal(row?.status, "FAILED");
  assert.match(row?.error ?? "", /interrupted/);
});

test("a live claim is still protected from a second confirmation", async () => {
  if (!dbAvailable) return;
  const action = await createAction({ userId: `${prefix}-owner`, status: "CONFIRMING" });
  const fresh = new Date().toISOString().slice(0, 23).replace("T", " ");
  await prisma.$executeRaw`UPDATE "AssistantAction" SET "claimedAt" = ${fresh}::timestamp WHERE id = ${action.id}`;

  await assert.rejects(confirmAction(ctxFor(`${prefix}-owner`), action.id), (error) => (expectHttpError(error, 409, "ASSISTANT_ACTION_HANDLED"), true));
  assert.equal((await prisma.assistantAction.findUnique({ where: { id: action.id } }))?.status, "CONFIRMING");
});
