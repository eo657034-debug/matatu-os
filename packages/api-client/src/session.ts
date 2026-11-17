import type { UserSummary } from "@matatu/shared-types";
import type { MatatuApiClient } from "./index.js";

// A browser sign-in that dies with the tab is not usable for a SACCO office:
// staff close the window and reopen it all day. The session therefore lives in
// localStorage and renews itself through the rotating refresh token. Rotation
// reuse detection revokes the whole session, so refreshes are single-flight:
// two parallel 401s must never present the same refresh token twice.
export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: UserSummary;
}

export interface SessionResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: UserSummary;
}

function parse(raw: string | null): StoredSession | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredSession>;
    if (!value.accessToken || !value.refreshToken || !value.user) return null;
    return value as StoredSession;
  } catch {
    return null;
  }
}

function read(storageKey: string): StoredSession | null {
  try {
    return parse(localStorage.getItem(storageKey));
  } catch {
    return null;
  }
}

function write(storageKey: string, session: StoredSession) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(session));
  } catch {
    // Private-mode or quota failures leave the in-memory token working for
    // this tab; the next launch simply asks for the password again.
  }
}

export function sessionToken(storageKey: string): string | undefined {
  return read(storageKey)?.accessToken;
}

/**
 * Only a rejected credential or revoked session may end a stored sign-in.
 * A rate limit, an outage or a 5xx must keep the session and retry later.
 */
export function sessionRejected(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

function bindRefresher(api: MatatuApiClient, storageKey: string) {
  let inflight: Promise<boolean> | null = null;
  api.setRefresher(() => {
    if (!inflight) {
      inflight = (async () => {
        const stored = read(storageKey);
        if (!stored) return false;
        try {
          const renewed = await api.refresh(stored.refreshToken);
          write(storageKey, { ...stored, ...renewed });
          api.setToken(renewed.accessToken);
          return true;
        } catch {
          endSession(api, storageKey);
          return false;
        }
      })().finally(() => { inflight = null; });
    }
    return inflight;
  });
}

/** Stores a fresh sign-in and keeps the client's bearer token in step. */
export function startSession(api: MatatuApiClient, storageKey: string, result: SessionResult) {
  bindRefresher(api, storageKey);
  write(storageKey, {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresAt: result.expiresAt,
    user: result.user
  });
  api.setToken(result.accessToken);
}

/** Restores a previous sign-in; the first request renews it if it has aged out. */
export function resumeSession(api: MatatuApiClient, storageKey: string): StoredSession | null {
  bindRefresher(api, storageKey);
  const stored = read(storageKey);
  if (!stored) return null;
  api.setToken(stored.accessToken);
  return stored;
}

export function endSession(api: MatatuApiClient, storageKey: string) {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
  api.setToken(undefined);
}
