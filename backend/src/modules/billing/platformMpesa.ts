import { createHash, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";
import { HttpError } from "../../http/errors.js";
import { platformCredentials, type MpesaCredentials } from "../payments/tenantMpesa.js";

// Premium subscriptions are platform revenue, so they are collected into the
// platform's own Daraja short code rather than a tenant's. A tenant account must
// never receive them, which is why this helper never consults resolveSaccoMpesa.
export const SUBSCRIPTION_CALLBACK_PATH = "/api/v1/subscriptions/mpesa/callback";

export function subscriptionCallbackToken(): string | null {
  return env.SUBSCRIPTION_CALLBACK_TOKEN ?? env.MPESA_CALLBACK_TOKEN ?? null;
}

export function subscriptionCallbackUrl(): string | null {
  if (env.SUBSCRIPTION_CALLBACK_URL) return env.SUBSCRIPTION_CALLBACK_URL;
  const base = env.PUBLIC_API_BASE_URL ?? (env.MPESA_CALLBACK_URL ? new URL(env.MPESA_CALLBACK_URL).origin : null);
  if (!base) return null;
  return `${base.replace(/\/$/, "")}${SUBSCRIPTION_CALLBACK_PATH}`;
}

export function subscriptionMpesaCredentials(): MpesaCredentials | null {
  const base = platformCredentials();
  const callbackUrl = subscriptionCallbackUrl();
  if (!base || !base.passkey || !callbackUrl) return null;
  const url = new URL(callbackUrl);
  const token = subscriptionCallbackToken();
  if (token) url.searchParams.set("token", token);
  return { ...base, callbackUrl: url.toString() };
}

function sameSecret(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function requireSubscriptionCallbackToken(provided: string | null): void {
  const expected = subscriptionCallbackToken();
  if (!expected) {
    // Production config validation forces a token whenever platform M-Pesa is
    // configured, so this fail-open path only exists for local development.
    if (env.NODE_ENV === "production") {
      throw new HttpError(401, "Subscription callback token is not configured", "SUBSCRIPTION_CALLBACK_UNAUTHORIZED");
    }
    return;
  }
  if (!provided || !sameSecret(provided, expected)) {
    throw new HttpError(401, "Invalid subscription callback token", "SUBSCRIPTION_CALLBACK_UNAUTHORIZED");
  }
}
