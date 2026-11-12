import { createHash, randomInt } from "node:crypto";

/**
 * Single-use MFA recovery codes. Ten codes are issued, each 40 bits drawn from
 * an unambiguous alphabet (no I, L, O, U) and shown once. Only a SHA-256 hash is
 * stored, so a database read cannot reveal usable codes.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const RECOVERY_CODE_COUNT = 10;
const GROUP_LENGTH = 4;
const GROUPS = 2;

export function generateRecoveryCode(): string {
  let raw = "";
  for (let index = 0; index < GROUP_LENGTH * GROUPS; index += 1) {
    raw += ALPHABET[randomInt(ALPHABET.length)];
  }
  return raw.match(new RegExp(`.{1,${GROUP_LENGTH}}`, "g"))!.join("-");
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(generateRecoveryCode());
  return [...codes];
}

/** Accepts lowercase, spaces, or a missing dash so a typed code is not lost to formatting. */
export function normalizeRecoveryCode(input: string): string {
  return input.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function hashRecoveryCode(input: string): string {
  return createHash("sha256").update(`mfa-recovery:${normalizeRecoveryCode(input)}`).digest("hex");
}

/** A six-digit TOTP can never be mistaken for a recovery code, and vice versa. */
export function looksLikeRecoveryCode(input: string): boolean {
  return normalizeRecoveryCode(input).length === GROUP_LENGTH * GROUPS && !/^\d{6}$/.test(input.trim());
}
