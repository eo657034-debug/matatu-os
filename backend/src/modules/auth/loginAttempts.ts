export const MAX_FAILED_LOGIN_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

type LoginAttempt = {
  count: number;
  lockedUntil: number;
  lastSeenAt: number;
};

export class LoginAttemptTracker {
  private readonly attempts = new Map<string, LoginAttempt>();

  isLocked(key: string, now = Date.now()): boolean {
    this.removeExpired(now);
    const attempt = this.attempts.get(key);
    return attempt !== undefined && attempt.lockedUntil > now;
  }

  recordFailure(key: string, now = Date.now()): void {
    this.removeExpired(now);
    const attempt = this.attempts.get(key) ?? { count: 0, lockedUntil: 0, lastSeenAt: now };
    attempt.count += 1;
    attempt.lastSeenAt = now;
    if (attempt.count >= MAX_FAILED_LOGIN_ATTEMPTS) {
      attempt.lockedUntil = now + LOGIN_LOCKOUT_MS;
    }
    this.attempts.set(key, attempt);
  }

  clear(key: string): void {
    this.attempts.delete(key);
  }

  private removeExpired(now: number): void {
    for (const [key, attempt] of this.attempts) {
      const expiredLockout = attempt.lockedUntil > 0 && attempt.lockedUntil <= now;
      const expiredFailures = now - attempt.lastSeenAt >= LOGIN_LOCKOUT_MS;
      if (expiredLockout || expiredFailures) {
        this.attempts.delete(key);
      }
    }
  }
}
