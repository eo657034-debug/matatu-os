import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";

const VERSION = "matatu1";
const MAX_TOKEN_LENGTH = 512;

function signingKey() {
  const explicit = process.env.BOARDING_PASS_SECRET;
  return explicit && explicit.length >= 32 ? explicit : env.JWT_SECRET;
}

function signature(bookingId: string, tripId: string, issuedAtSeconds: number) {
  return createHmac("sha256", signingKey())
    .update(`${VERSION}|${bookingId}|${tripId}|${issuedAtSeconds}`)
    .digest("base64url");
}

export interface BoardingTokenPayload {
  bookingId: string;
  tripId: string;
  issuedAtSeconds: number;
}

export function issueBoardingToken(payload: BoardingTokenPayload) {
  return [VERSION, payload.bookingId, payload.tripId, payload.issuedAtSeconds, signature(payload.bookingId, payload.tripId, payload.issuedAtSeconds)].join(".");
}

export function verifyBoardingToken(token: string): BoardingTokenPayload | null {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  const [version, bookingId, tripId, issuedAtRaw, providedSignature, ...extra] = token.trim().split(".");
  if (version !== VERSION || !bookingId || !tripId || !issuedAtRaw || !providedSignature || extra.length > 0) return null;
  const issuedAtSeconds = Number(issuedAtRaw);
  if (!Number.isSafeInteger(issuedAtSeconds) || issuedAtSeconds <= 0) return null;
  const expected = Buffer.from(signature(bookingId, tripId, issuedAtSeconds));
  const provided = Buffer.from(providedSignature);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return null;
  return { bookingId, tripId, issuedAtSeconds };
}
