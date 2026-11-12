/**
 * Database-backed settlement sweep and maintenance tests.
 * Fixtures use the `itest-sweep-` prefix and are removed after the run.
 * Skipped when PostgreSQL is unreachable or when the local database already
 * holds stale money rows that belong to a running deployment.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../db/prisma.js";
import { closeStalePendingPayments, STALE_PAYMENT_TTL_MS } from "../jobs/sweeps.js";
import { runSettlementSweep } from "../jobs/scheduler.js";
import { MAINTENANCE_RETENTION, runMaintenance } from "../jobs/maintenance.js";
import { renderMetrics } from "../observability/metrics.js";
import type { StkQueryResult } from "../modules/payments/provider.js";

const prefix = `itest-sweep-${randomUUID().slice(0, 8)}`;
const startedAt = new Date();
let dbAvailable = false;
const extraPaymentIds: string[] = [];
const extraBookingIds: string[] = [];

let saccoId = "";
let userId = "";
let driverUserId = "";
let bookingStaleId = "";
let bookingFreshId = "";
let stalePaymentId = "";
let freshPaymentId = "";
let stalePayoutId = "";
let approvalPayoutId = "";
let freshPayoutId = "";
const maintenanceIds: { sessions: string[]; grants: string[]; lockouts: string[]; outbox: string[] } = {
  sessions: [],
  grants: [],
  lockouts: [],
  outbox: []
};
const bucketKeys = [`${prefix}-expired`, `${prefix}-active`];

before(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    console.log("# sweep integration tests skipped: database unavailable");
    return;
  }

  const now = new Date();
  const staleCutoff = new Date(now.getTime() - STALE_PAYMENT_TTL_MS);
  const foreignPayments = await prisma.payment.count({
    where: { OR: [{ provider: "MPESA", status: "PENDING", createdAt: { lte: staleCutoff } }, { provider: "MPESA_C2B", status: "PENDING" }] }
  });
  const foreignPayouts = await prisma.payout.count({
    where: { mode: "LIVE", status: "PENDING", updatedAt: { lte: staleCutoff } }
  });
  if (foreignPayments + foreignPayouts > 0) {
    console.log("# sweep integration tests skipped: the database holds money rows awaiting a real provider result");
    return;
  }
  dbAvailable = true;

  const { hashPassword } = await import("../modules/auth/passwords.js");
  const passwordHash = await hashPassword("SweepTest-Passw0rd!");
  const digits = randomUUID().replace(/\D/g, "").padEnd(7, "0").slice(0, 7);

  const sacco = await prisma.sacco.create({
    data: { id: `${prefix}-sacco`, name: "ITest Sweep Sacco", registration: `${prefix}-REG`, active: true }
  });
  saccoId = sacco.id;

  const passenger = await prisma.user.create({
    data: { phone: `+25470${digits}`, displayName: "ITest Sweep Passenger", role: "PASSENGER", passwordHash }
  });
  userId = passenger.id;

  const driverUser = await prisma.user.create({
    data: { phone: `+25471${digits}`, displayName: "ITest Sweep Driver", role: "DRIVER", passwordHash }
  });
  driverUserId = driverUser.id;
  const vehicle = await prisma.vehicle.create({
    data: { saccoId, fleetNumber: `${prefix}-FLEET`, plateNumber: "KTT 902A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", active: true }
  });
  const route = await prisma.route.create({
    data: { saccoId, name: "ITest Sweep Route", origin: "Alpha", destination: "Beta", active: true }
  });
  const driver = await prisma.driver.create({ data: { userId: driverUser.id, licenseNo: `${prefix}-LIC` } });
  const trip = await prisma.trip.create({
    data: { saccoId, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED", scheduledAt: new Date(now.getTime() + 3_600_000) }
  });
  const makeBooking = async (label: string) => {
    const booking = await prisma.booking.create({
      data: {
        reference: `${prefix}-${label}-${randomUUID().slice(0, 6)}`,
        passengerId: userId,
        tripId: trip.id,
        seats: 1,
        idempotencyKey: `${prefix}-${label}-${randomUUID()}`,
        fareAmountMinor: 15000,
        currency: "KES",
        status: "HELD",
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000)
      }
    });
    return booking.id;
  };
  bookingStaleId = await makeBooking("stale");
  bookingFreshId = await makeBooking("fresh");

  const stalePayment = await prisma.payment.create({
    data: {
      bookingId: bookingStaleId,
      provider: "MPESA",
      idempotencyKey: `${prefix}-pay-stale`,
      checkoutRequestId: `${prefix}-checkout-stale`,
      phone: "+254700000001",
      amountMinor: 15000,
      status: "PENDING",
      createdAt: new Date(now.getTime() - 20 * 60_000)
    }
  });
  stalePaymentId = stalePayment.id;
  const freshPayment = await prisma.payment.create({
    data: {
      bookingId: bookingFreshId,
      provider: "MPESA",
      idempotencyKey: `${prefix}-pay-fresh`,
      checkoutRequestId: `${prefix}-checkout-fresh`,
      phone: "+254700000002",
      amountMinor: 15000,
      status: "PENDING",
      createdAt: now
    }
  });
  freshPaymentId = freshPayment.id;

  const payoutBase = {
    saccoId,
    requestedById: userId,
    mode: "LIVE" as const,
    accountType: "VEHICLE_OWNER_PAYOUT" as const,
    phone: "+254700000003",
    amountMinor: 5000,
    remarks: "itest sweep payout"
  };
  const stalePayout = await prisma.payout.create({
    data: {
      ...payoutBase,
      idempotencyKey: `${prefix}-payout-stale`,
      status: "PENDING",
      conversationId: `${prefix}-conv-stale`,
      resultCode: 0,
      resultDescription: "Accepted by M-Pesa",
      requestedAt: new Date(now.getTime() - 30 * 60_000),
      updatedAt: new Date(now.getTime() - 20 * 60_000)
    }
  });
  stalePayoutId = stalePayout.id;
  const approvalPayout = await prisma.payout.create({
    data: {
      ...payoutBase,
      idempotencyKey: `${prefix}-payout-approval`,
      status: "PENDING",
      approvalRequired: true,
      requestedAt: new Date(now.getTime() - 60 * 60_000),
      updatedAt: new Date(now.getTime() - 60 * 60_000)
    }
  });
  approvalPayoutId = approvalPayout.id;
  const freshPayout = await prisma.payout.create({
    data: {
      ...payoutBase,
      idempotencyKey: `${prefix}-payout-fresh`,
      status: "PENDING",
      conversationId: `${prefix}-conv-fresh`,
      resultCode: 0,
      requestedAt: now,
      updatedAt: now
    }
  });
  freshPayoutId = freshPayout.id;
});

after(async () => {
  if (!dbAvailable) {
    await prisma.$disconnect();
    return;
  }
  try {
    await prisma.paymentEvent.deleteMany({
      where: { paymentId: { in: [stalePaymentId, freshPaymentId, ...extraPaymentIds] } }
    });
    await prisma.payment.deleteMany({ where: { bookingId: { in: [bookingStaleId, bookingFreshId, ...extraBookingIds] } } });
    await prisma.booking.deleteMany({ where: { id: { in: [bookingStaleId, bookingFreshId, ...extraBookingIds] } } });
    await prisma.payout.deleteMany({ where: { saccoId } });
    await prisma.rateLimitBucket.deleteMany({ where: { keyHash: { in: bucketKeys } } });
    await prisma.authLockout.deleteMany({ where: { keyHash: { startsWith: prefix } } });
    await prisma.session.deleteMany({ where: { id: { in: maintenanceIds.sessions } } });
    await prisma.stepUpGrant.deleteMany({ where: { id: { in: maintenanceIds.grants } } });
    await prisma.outboxMessage.deleteMany({ where: { dedupeKey: { startsWith: prefix } } });
    await prisma.trip.deleteMany({ where: { saccoId } });
    await prisma.route.deleteMany({ where: { saccoId } });
    await prisma.vehicle.deleteMany({ where: { saccoId } });
    await prisma.sacco.deleteMany({ where: { id: saccoId } });
    await prisma.auditEvent.deleteMany({
      where: {
        OR: [
          { entityId: { in: [stalePayoutId, approvalPayoutId, freshPayoutId] } },
          { action: "PAYMENT_STALE_CLOSED", createdAt: { gte: startedAt } },
          { action: "PAYMENT_RECONCILIATION_REQUIRED", createdAt: { gte: startedAt } }
        ]
      }
    });
    await prisma.session.deleteMany({ where: { userId } });
    await prisma.stepUpGrant.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, driverUserId] } } });
  } finally {
    await prisma.$disconnect();
  }
});

test("stale STK payments close with an evidence event while fresh ones stay pending", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const result = await closeStalePendingPayments();
  assert.equal(result.closed, 1);
  assert.deepEqual(result.paymentIds, [stalePaymentId]);

  const stale = await prisma.payment.findUnique({ where: { id: stalePaymentId } });
  assert.equal(stale?.status, "FAILED");
  const fresh = await prisma.payment.findUnique({ where: { id: freshPaymentId } });
  assert.equal(fresh?.status, "PENDING");

  const event = await prisma.paymentEvent.findUnique({ where: { providerEventId: `stale:${stalePaymentId}` } });
  assert.equal(event?.eventType, "STALE_PAYMENT_CLOSED");
  assert.equal(event?.paymentId, stalePaymentId);

  const again = await closeStalePendingPayments();
  assert.equal(again.closed, 0);

  assert.match(renderMetrics(), /matatu_stale_payments_closed_total 1/);
});

test("Daraja decides whether a stale STK attempt closes cleanly or needs reconciliation", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const now = new Date();
  const trip = await prisma.trip.findFirstOrThrow({ where: { saccoId } });
  const makeStale = async (label: string) => {
    const booking = await prisma.booking.create({
      data: {
        reference: `${prefix}-reconcile-${label}-${randomUUID().slice(0, 6)}`,
        passengerId: userId,
        tripId: trip.id,
        seats: 1,
        idempotencyKey: `${prefix}-reconcile-${label}-${randomUUID()}`,
        fareAmountMinor: 15000,
        currency: "KES",
        status: "HELD",
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000)
      }
    });
    extraBookingIds.push(booking.id);
    const row = await prisma.payment.create({
      data: {
        bookingId: booking.id,
        provider: "MPESA",
        idempotencyKey: `${prefix}-reconcile-${label}`,
        checkoutRequestId: `ws_CO_${randomUUID().replace(/-/g, "")}`,
        phone: "+254700000010",
        amountMinor: 15000,
        status: "PENDING",
        createdAt: new Date(now.getTime() - 20 * 60_000)
      }
    });
    extraPaymentIds.push(row.id);
    return row;
  };

  const terminal = await makeStale("terminal");
  const paid = await makeStale("paid");
  const unqueryable = await makeStale("unqueryable");

  const outcomes = new Map<string, StkQueryResult | null>([
    [terminal.checkoutRequestId!, { outcome: "TERMINAL_FAILURE", resultCode: 1032, description: "Request cancelled by user" }],
    [paid.checkoutRequestId!, { outcome: "SUCCESS", resultCode: 0, description: "The transaction has been completed successfully" }],
    [unqueryable.checkoutRequestId!, null]
  ]);
  const result = await closeStalePendingPayments(now, () => async (id) => outcomes.get(id) ?? null);

  assert.equal(result.closed, 1, "only the provider-confirmed failure closes cleanly");
  assert.ok(result.reconciliation >= 2, "a paid or unreadable attempt is flagged, never silently closed");

  const terminalRow = await prisma.payment.findUniqueOrThrow({ where: { id: terminal.id } });
  assert.equal(terminalRow.status, "FAILED");
  const terminalEvent = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: `stale:${terminal.id}` } });
  assert.equal(terminalEvent.eventType, "STALE_PAYMENT_CLOSED");
  assert.equal((terminalEvent.payload as { resultCode?: number }).resultCode, 1032);

  const paidEvent = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: `stale-unconfirmed:${paid.id}` } });
  assert.equal(paidEvent.eventType, "RECONCILIATION_REQUIRED");
  assert.equal((paidEvent.payload as { outcome?: string }).outcome, "SUCCESS");
  assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: paid.id } })).status, "FAILED");
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "PAYMENT_RECONCILIATION_REQUIRED", createdAt: { gte: startedAt } } }));

  const unqueryableEvent = await prisma.paymentEvent.findUniqueOrThrow({ where: { providerEventId: `stale-unconfirmed:${unqueryable.id}` } });
  assert.equal(unqueryableEvent.eventType, "RECONCILIATION_REQUIRED");
  assert.match(renderMetrics(), /matatu_stale_payments_reconciliation_total [2-9]/);
});

test("submitted live payouts with no B2C result move to reconciliation; unapproved ones do not", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  await runSettlementSweep();

  const stale = await prisma.payout.findUnique({ where: { id: stalePayoutId } });
  assert.equal(stale?.status, "RECONCILIATION_REQUIRED");
  assert.ok(stale?.completedAt);
  assert.match(stale?.resultDescription ?? "", /No M-Pesa B2C result/);

  const awaitingApproval = await prisma.payout.findUnique({ where: { id: approvalPayoutId } });
  assert.equal(awaitingApproval?.status, "PENDING");
  const fresh = await prisma.payout.findUnique({ where: { id: freshPayoutId } });
  assert.equal(fresh?.status, "PENDING");

  const audit = await prisma.auditEvent.findFirst({
    where: { action: "PAYOUT_RECONCILIATION_REQUIRED", entityId: stalePayoutId }
  });
  assert.ok(audit);

  await runSettlementSweep();
  const stillOne = await prisma.payout.findUnique({ where: { id: stalePayoutId } });
  assert.equal(stillOne?.status, "RECONCILIATION_REQUIRED");
  assert.match(renderMetrics(), /matatu_stale_payouts_flagged_total 1/);
  assert.match(renderMetrics(), /matatu_jobs_runs_total\{job="settlement_sweep",outcome="success"\} \d+/);
});

test("maintenance removes only expired auth, limiter, and delivered outbox rows", async (t) => {
  if (!dbAvailable) return t.skip("database unavailable");

  const now = new Date();
  const days = (count: number) => new Date(now.getTime() - count * 24 * 60 * 60_000);

  const oldSession = await prisma.session.create({
    data: { userId, tokenHash: `${prefix}-session-old`, expiresAt: days(40) }
  });
  const recentExpiredSession = await prisma.session.create({
    data: { userId, tokenHash: `${prefix}-session-recent`, expiresAt: days(1) }
  });
  const revokedSession = await prisma.session.create({
    data: {
      userId,
      tokenHash: `${prefix}-session-revoked`,
      expiresAt: new Date(now.getTime() + 86_400_000),
      revokedAt: days(30)
    }
  });
  maintenanceIds.sessions.push(oldSession.id, recentExpiredSession.id, revokedSession.id);

  const oldGrant = await prisma.stepUpGrant.create({
    data: { userId, scope: "finance.disburse", expiresAt: new Date(now.getTime() - 48 * 3_600_000) }
  });
  const freshGrant = await prisma.stepUpGrant.create({
    data: { userId, scope: "payments.credentials.manage", expiresAt: new Date(now.getTime() - 3_600_000) }
  });
  maintenanceIds.grants.push(oldGrant.id, freshGrant.id);

  await prisma.rateLimitBucket.create({
    data: { scope: "itest", keyHash: bucketKeys[0]!, hits: 5, resetAt: new Date(now.getTime() - 60_000) }
  });
  await prisma.rateLimitBucket.create({
    data: { scope: "itest", keyHash: bucketKeys[1]!, hits: 1, resetAt: new Date(now.getTime() + 60_000) }
  });

  const oldLockout = await prisma.authLockout.create({
    data: { scope: "login", keyHash: `${prefix}-lockout-old`, failures: 5, lockedUntil: days(30) }
  });
  const recentLockout = await prisma.authLockout.create({
    data: { scope: "login", keyHash: `${prefix}-lockout-recent`, failures: 5, lockedUntil: new Date(now.getTime() + 60_000) }
  });
  const idleLockout = await prisma.authLockout.create({
    data: { scope: "login", keyHash: `${prefix}-lockout-idle`, failures: 2, updatedAt: days(30) }
  });
  maintenanceIds.lockouts.push(oldLockout.id, recentLockout.id, idleLockout.id);

  await prisma.outboxMessage.create({
    data: {
      kind: "SMS",
      dedupeKey: `${prefix}-outbox-old`,
      recipientEnc: "v1:x.y.z",
      payloadEnc: "v1:x.y.z",
      status: "SENT",
      sentAt: days(40),
      createdAt: days(40)
    }
  });
  await prisma.outboxMessage.create({
    data: {
      kind: "SMS",
      dedupeKey: `${prefix}-outbox-recent`,
      recipientEnc: "v1:x.y.z",
      payloadEnc: "v1:x.y.z",
      status: "SENT",
      sentAt: days(1),
      createdAt: days(1)
    }
  });
  await prisma.outboxMessage.create({
    data: {
      kind: "SMS",
      dedupeKey: `${prefix}-outbox-pending`,
      recipientEnc: "v1:x.y.z",
      payloadEnc: "v1:x.y.z",
      status: "PENDING",
      createdAt: days(40)
    }
  });

  // Maintenance counts every due row in the database, including rows left by
  // earlier development sessions, so the expectation is measured, not assumed.
  const sessionCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.sessionDays * 86_400_000);
  const stepUpCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.stepUpGrantHours * 3_600_000);
  const lockoutCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.lockoutDays * 86_400_000);
  const outboxCutoff = new Date(now.getTime() - MAINTENANCE_RETENTION.outboxDays * 86_400_000);
  const dueSessions = await prisma.session.count({ where: { OR: [{ expiresAt: { lt: sessionCutoff } }, { revokedAt: { not: null, lt: sessionCutoff } }] } });
  const dueGrants = await prisma.stepUpGrant.count({ where: { expiresAt: { lt: stepUpCutoff } } });
  const dueBuckets = await prisma.rateLimitBucket.count({ where: { resetAt: { lt: now } } });
  const dueLockouts = await prisma.authLockout.count({ where: { OR: [{ lockedUntil: { not: null, lt: lockoutCutoff } }, { lockedUntil: null, updatedAt: { lt: lockoutCutoff } }] } });
  const dueOutbox = await prisma.outboxMessage.count({ where: { status: { in: ["SENT", "FAILED"] }, createdAt: { lt: outboxCutoff } } });

  const result = await runMaintenance(now);
  assert.equal(result.sessions, dueSessions);
  assert.equal(result.stepUpGrants, dueGrants);
  assert.equal(result.rateLimitBuckets, dueBuckets);
  assert.equal(result.authLockouts, dueLockouts);
  assert.equal(result.outboxMessages, dueOutbox);

  assert.equal(await prisma.session.findUnique({ where: { id: oldSession.id } }), null);
  assert.ok(await prisma.session.findUnique({ where: { id: recentExpiredSession.id } }));
  assert.equal(await prisma.session.findUnique({ where: { id: revokedSession.id } }), null);
  assert.equal(await prisma.stepUpGrant.findUnique({ where: { id: oldGrant.id } }), null);
  assert.ok(await prisma.stepUpGrant.findUnique({ where: { id: freshGrant.id } }));
  assert.ok(await prisma.rateLimitBucket.findUnique({ where: { scope_keyHash: { scope: "itest", keyHash: bucketKeys[1]! } } }));
  assert.equal(await prisma.authLockout.findUnique({ where: { id: oldLockout.id } }), null);
  assert.ok(await prisma.authLockout.findUnique({ where: { id: recentLockout.id } }));
  assert.equal(await prisma.authLockout.findUnique({ where: { id: idleLockout.id } }), null);
  assert.equal(await prisma.outboxMessage.findUnique({ where: { dedupeKey: `${prefix}-outbox-old` } }), null);
  assert.ok(await prisma.outboxMessage.findUnique({ where: { dedupeKey: `${prefix}-outbox-recent` } }));
  assert.ok(await prisma.outboxMessage.findUnique({ where: { dedupeKey: `${prefix}-outbox-pending` } }));

  assert.match(renderMetrics(), new RegExp(`matatu_maintenance_deleted_total\\{table="sessions"\\} ${result.sessions}`));
});
