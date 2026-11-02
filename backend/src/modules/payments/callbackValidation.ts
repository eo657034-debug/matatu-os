export function isMpesaCallbackAuthorized(
  expectedToken: string | undefined,
  authorizationHeader: string | undefined,
  callbackTokenHeader: string | undefined
): boolean {
  if (!expectedToken) return true;
  const authorizationToken = authorizationHeader?.replace(/^Bearer\s+/i, "");
  return authorizationToken === expectedToken || callbackTokenHeader === expectedToken;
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
