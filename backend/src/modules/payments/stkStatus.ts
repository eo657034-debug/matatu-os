import { queryStkStatus, type StkQueryResult } from "./provider.js";
import { resolveSaccoMpesa, type MpesaCredentials } from "./tenantMpesa.js";

/**
 * Looks up what Daraja recorded for an STK attempt. `null` means the attempt could not be
 * queried at all (no credentials for that short code), which callers must treat as unconfirmed
 * rather than as a failure.
 */
export type StkStatusLookup = (checkoutRequestId: string) => Promise<StkQueryResult | null>;

export type StkStatusLookupFactory = (saccoId: string) => StkStatusLookup;

// Only a real Daraja checkout ID can be queried. Local fixtures and legacy rows keep the
// timeout-close path instead of spending a provider call on an ID Daraja will reject.
export function isDarajaCheckoutId(checkoutRequestId: string | null | undefined): checkoutRequestId is string {
  return typeof checkoutRequestId === "string" && /^ws_CO_[A-Za-z0-9]+$/.test(checkoutRequestId);
}

export function canQueryStk(credentials: MpesaCredentials): boolean {
  return Boolean(credentials.consumerKey && credentials.consumerSecret && credentials.shortCode && credentials.passkey);
}

/**
 * Runs a lookup without ever throwing. A missing result means the attempt could not be queried,
 * which callers must keep distinct from a provider-confirmed failure.
 */
export async function queryStkSafely(lookup: StkStatusLookup, checkoutRequestId: string): Promise<StkQueryResult> {
  try {
    const result = await lookup(checkoutRequestId);
    return result ?? { outcome: "UNKNOWN", resultCode: null, description: "No Daraja credentials available to query this attempt" };
  } catch (error) {
    return { outcome: "UNKNOWN", resultCode: null, description: error instanceof Error ? error.message.slice(0, 200) : "M-Pesa status query failed" };
  }
}

/** Builds one lookup per SACCO so a settlement sweep resolves each tenant's credentials once. */
export function createSaccoStkLookup(saccoId: string): StkStatusLookup {
  let cached: Promise<StkStatusLookup> | undefined;
  return (checkoutRequestId) => {
    cached ??= (async () => {
      const resolved = await resolveSaccoMpesa(saccoId);
      if (!resolved || !canQueryStk(resolved.credentials)) return async () => null;
      const credentials = resolved.credentials;
      return (id: string) => queryStkStatus(credentials, id);
    })();
    return cached.then((lookup) => lookup(checkoutRequestId));
  };
}
