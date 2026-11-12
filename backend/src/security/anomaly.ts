import { recordAudit } from "../modules/audit/audit.js";

/**
 * Application-level intrusion detection (the IDS/SIEM analog for an app
 * without a dedicated SOC pipe). Sliding-window detectors watch two high-value
 * abuse patterns — credential-stuffing login spikes and payout bursts — and,
 * when a key crosses its threshold, emit a durable SECURITY_ALERT audit event.
 * Detection is deliberately side-effect-only and never allowed to alter or fail
 * the request it observes.
 */

export type AnomalyKind = "LOGIN_SPIKE" | "PAYOUT_BURST" | "MFA_FAILURE_SPIKE";

export interface AnomalyRule {
  kind: AnomalyKind;
  threshold: number;
  windowMs: number;
  cooldownMs: number;
}

export interface AnomalyAlert {
  kind: AnomalyKind;
  key: string;
  count: number;
}

export class AnomalyDetector {
  private readonly hits = new Map<string, number[]>();
  private readonly lastAlert = new Map<string, number>();

  constructor(
    private readonly rule: AnomalyRule,
    private readonly onAlert: (alert: AnomalyAlert) => void | Promise<void>
  ) {}

  async observe(key: string, now = Date.now()): Promise<boolean> {
    const { threshold, windowMs, cooldownMs } = this.rule;
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    recent.push(now);
    this.hits.set(key, recent);

    const lastAlertAt = this.lastAlert.get(key);
    if (recent.length >= threshold && (lastAlertAt === undefined || now - lastAlertAt >= cooldownMs)) {
      this.lastAlert.set(key, now);
      await this.onAlert({ kind: this.rule.kind, key, count: recent.length });
      return true;
    }
    return false;
  }
}

// Production detectors. entityId carries the aggregate key (IP or SACCO id),
// never a phone number or credential.
export const loginSpikeDetector = new AnomalyDetector(
  { kind: "LOGIN_SPIKE", threshold: 6, windowMs: 15 * 60_000, cooldownMs: 15 * 60_000 },
  (alert) => recordAudit({
    action: "SECURITY_ALERT_LOGIN_SPIKE",
    entity: "Security",
    entityId: alert.key,
    metadata: { ip: alert.key, failedLoginsInWindow: alert.count }
  })
);

export const payoutBurstDetector = new AnomalyDetector(
  { kind: "PAYOUT_BURST", threshold: 5, windowMs: 10 * 60_000, cooldownMs: 10 * 60_000 },
  (alert) => recordAudit({
    action: "SECURITY_ALERT_PAYOUT_BURST",
    entity: "Security",
    entityId: alert.key,
    metadata: { saccoId: alert.key, payoutsInWindow: alert.count }
  })
);

export async function observeLoginFailure(ip: string): Promise<void> {
  try {
    await loginSpikeDetector.observe(ip);
  } catch {
    // Detection must never change or fail the authentication outcome.
  }
}

export const mfaFailureDetector = new AnomalyDetector(
  { kind: "MFA_FAILURE_SPIKE", threshold: 5, windowMs: 10 * 60_000, cooldownMs: 10 * 60_000 },
  (alert) => recordAudit({
    action: "SECURITY_ALERT_MFA_FAILURE_SPIKE",
    entity: "Security",
    entityId: alert.key,
    metadata: { ip: alert.key, failedCodesInWindow: alert.count }
  })
);

export async function observeMfaFailure(ip: string): Promise<void> {
  try {
    await mfaFailureDetector.observe(ip);
  } catch {
    // Detection must never change or fail the MFA outcome.
  }
}

export async function observePayoutBurst(saccoId: string): Promise<void> {
  try {
    await payoutBurstDetector.observe(saccoId);
  } catch {
    // Detection must never change or fail a payout that already succeeded.
  }
}
