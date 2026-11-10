import { createHash, timingSafeEqual } from "node:crypto";

function constantTimeEquals(a: string, b: string): boolean {
  // Digest both sides to fixed-length buffers so length (and content) is
  // compared without leaking how many leading bytes matched.
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function isMpesaCallbackAuthorized(
  expectedToken: string | undefined,
  authorizationHeader: string | undefined,
  callbackTokenHeader: string | undefined
): boolean {
  // When no callback token is configured the shared secret is not in use
  // (development/test). Production config validation requires the token, so
  // this fail-open path is unreachable in a correctly configured deployment.
  if (!expectedToken) return true;
  const authorizationToken = authorizationHeader?.replace(/^Bearer\s+/i, "");
  if (authorizationToken && constantTimeEquals(authorizationToken, expectedToken)) return true;
  return Boolean(callbackTokenHeader) && constantTimeEquals(callbackTokenHeader as string, expectedToken);
}

export function isC2bConfirmationValid(input: {
  expectedAmountMinor: number | null;
  receivedAmountKes: number;
  expectedShortCode: string | undefined;
  receivedShortCode: string | undefined;
  bookingStatus: string;
  holdExpiresAt: Date | null;
  now: Date;
}): boolean {
  const receivedAmountMinor = Math.round(input.receivedAmountKes * 100);
  return input.expectedAmountMinor !== null
    && Number.isSafeInteger(receivedAmountMinor)
    && receivedAmountMinor === input.expectedAmountMinor
    && (!input.expectedShortCode || input.receivedShortCode === input.expectedShortCode)
    && input.bookingStatus === "HELD"
    && input.holdExpiresAt !== null
    && input.holdExpiresAt > input.now;
}

export function isStkCallbackAmountValid(
  expectedAmountMinor: number,
  receivedAmountKes: unknown,
  receipt: unknown
): boolean {
  const amountKes = typeof receivedAmountKes === "number" ? receivedAmountKes : Number(receivedAmountKes);
  return typeof receipt === "string"
    && receipt.trim().length > 0
    && Number.isFinite(amountKes)
    && amountKes === Math.max(1, Math.ceil(expectedAmountMinor / 100));
}
