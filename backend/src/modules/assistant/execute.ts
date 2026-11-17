import { env } from "../../config/env.js";
import type { HttpCall } from "./tools.js";

const TOOL_TIMEOUT_MS = 12_000;
// Only /api/v1 paths built by tools.ts reach here. The pattern rejects traversal
// and anything the assistant routes themselves live under, so a tool can never
// recurse into the assistant or reach a provider callback.
const SAFE_PATH = /^\/api\/v1\/(?!assistant\/)[A-Za-z0-9/_\-?=&.%+,:]*$/;

export interface InternalResult {
  status: number;
  ok: boolean;
  body: unknown;
}

/**
 * Executes a tool by calling the real API as the signed-in user. Every existing
 * guard — role checks, SACCO membership, entitlement, payout limits, step-up
 * MFA, idempotency, audit — therefore applies exactly as it does to the app.
 */
export async function callInternal(call: HttpCall, token: string): Promise<InternalResult> {
  if (!SAFE_PATH.test(call.path) || call.path.includes("..")) {
    throw new Error("Refusing an unsafe tool path");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOOL_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${env.PORT}${call.path}`, {
      method: call.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(call.body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      signal: controller.signal,
      ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {})
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, body };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      // The upstream request may still have completed; the caller must not retry
      // money tools blindly, so this surfaces as an unknown result.
      return { status: 0, ok: false, body: { error: { code: "TOOL_TIMEOUT", message: "The operation did not answer in time and its result is unknown" } } };
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function upstreamError(result: InternalResult): { status: number; code: string; message: string; details?: unknown } {
  const body = result.body as { error?: { code?: string; message?: string; details?: unknown } } | undefined;
  return {
    status: result.status >= 400 ? result.status : 502,
    code: body?.error?.code ?? "TOOL_FAILED",
    message: body?.error?.message ?? "The operation failed",
    details: body?.error?.details
  };
}
