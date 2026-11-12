import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Time-based one-time passwords (RFC 6238 with the RFC 4226 HOTP core):
 * SHA-1, 30-second period, 6 digits — the format every authenticator app
 * supports. Implemented directly on node:crypto so there is no third-party
 * dependency in the authentication path, and so the verification rules
 * (window, replay, constant-time compare) are explicit and testable.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
const DEFAULT_SECRET_BYTES = 20;

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  const normalized = input.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(bytes = DEFAULT_SECRET_BYTES): string {
  return base32Encode(randomBytes(bytes));
}

export function totpStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / (TOTP_PERIOD_SECONDS * 1000));
}

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    ((digest[offset] ?? 0) & 0x7f) << 24 |
    ((digest[offset + 1] ?? 0) & 0xff) << 16 |
    ((digest[offset + 2] ?? 0) & 0xff) << 8 |
    ((digest[offset + 3] ?? 0) & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

export interface TotpVerifyOptions {
  nowMs?: number;
  windowSteps?: number;
  /** Reject any window at or below this step (strict replay prevention). */
  lastUsedStep?: number | null;
}

/**
 * Returns the accepted time step, or null. Codes are compared in constant time
 * and only windows strictly greater than `lastUsedStep` are eligible.
 */
export function verifyTotpCode(secret: string, code: string, options: TotpVerifyOptions = {}): number | null {
  const candidate = code.replace(/\s/g, "");
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(candidate)) return null;

  const { nowMs = Date.now(), windowSteps = 1, lastUsedStep = null } = options;
  const current = totpStep(nowMs);
  const candidateBuffer = Buffer.from(candidate, "utf8");

  for (let step = current + windowSteps; step >= current - windowSteps; step -= 1) {
    if (lastUsedStep !== null && step <= lastUsedStep) continue;
    const expected = Buffer.from(totpCode(secret, step), "utf8");
    if (expected.length === candidateBuffer.length && timingSafeEqual(expected, candidateBuffer)) {
      return step;
    }
  }
  return null;
}

export function buildOtpAuthUri(input: { secret: string; accountName: string; issuer?: string }): string {
  const issuer = input.issuer ?? "Matatu OS";
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(input.accountName)}`;
  const params = new URLSearchParams({
    secret: input.secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS)
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
