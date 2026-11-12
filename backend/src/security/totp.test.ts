import { test } from "node:test";
import assert from "node:assert/strict";
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  generateTotpSecret,
  totpCode,
  totpStep,
  verifyTotpCode,
  TOTP_PERIOD_SECONDS
} from "./totp.js";

// RFC 6238 Appendix B test secret ("12345678901234567890"); the RFC lists
// 8-digit codes, and the 6-digit variant is the same value modulo 10^6.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

test("base32 round-trips and matches the RFC 4648 encoding of the TOTP test secret", () => {
  assert.equal(RFC_SECRET, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(base32Decode(RFC_SECRET).toString("ascii"), "12345678901234567890");
  assert.equal(base32Decode(RFC_SECRET.toLowerCase()).toString("ascii"), "12345678901234567890");
  assert.throws(() => base32Decode("NOT-BASE32-1"));
});

test("generated secrets are 160 bits of base32", () => {
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.notEqual(secret, generateTotpSecret());
  assert.equal(base32Decode(secret).length, 20);
});

test("TOTP codes match the RFC 6238 SHA-1 vectors", () => {
  const seconds = TOTP_PERIOD_SECONDS;
  const vectors: Array<[number, string]> = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"]
  ];
  for (const [timeSeconds, expected] of vectors) {
    assert.equal(totpCode(RFC_SECRET, Math.floor(timeSeconds / seconds)), expected, `code at ${timeSeconds}s`);
  }
});

test("verification accepts the current and adjacent windows, rejects older ones", () => {
  const step = 41_000_000;
  const nowMs = step * TOTP_PERIOD_SECONDS * 1000;
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step), { nowMs }), step);
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step - 1), { nowMs }), step - 1);
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step + 1), { nowMs }), step + 1);
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step - 2), { nowMs }), null);
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step + 2), { nowMs }), null);
});

test("verification refuses replays at or below the last accepted step", () => {
  const step = 41_000_000;
  const nowMs = step * TOTP_PERIOD_SECONDS * 1000;
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step), { nowMs, lastUsedStep: step }), null);
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step - 1), { nowMs, lastUsedStep: step }), null);
  assert.equal(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, step + 1), { nowMs, lastUsedStep: step }), step + 1);
});

test("malformed codes are rejected without throwing", () => {
  const nowMs = totpStep() * TOTP_PERIOD_SECONDS * 1000;
  assert.equal(verifyTotpCode(RFC_SECRET, "12345", { nowMs }), null);
  assert.equal(verifyTotpCode(RFC_SECRET, "abcdef", { nowMs }), null);
  assert.equal(verifyTotpCode(RFC_SECRET, "", { nowMs }), null);
});

test("provisioning URI is scannable and carries the standard parameters", () => {
  const uri = new URL(buildOtpAuthUri({ secret: RFC_SECRET, accountName: "+254700000001" }));
  assert.equal(uri.protocol, "otpauth:");
  assert.equal(uri.host, "totp");
  assert.ok(uri.pathname.startsWith("/Matatu%20OS:"));
  assert.ok(uri.pathname.endsWith("%2B254700000001"), uri.pathname);
  assert.equal(uri.searchParams.get("secret"), RFC_SECRET);
  assert.equal(uri.searchParams.get("issuer"), "Matatu OS");
  assert.equal(uri.searchParams.get("algorithm"), "SHA1");
  assert.equal(uri.searchParams.get("digits"), "6");
  assert.equal(uri.searchParams.get("period"), "30");
});
