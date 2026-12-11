import { test } from "node:test";
import assert from "node:assert/strict";
import { loginPhoneCandidates, normalizeLoginPhone } from "./phoneNumbers.js";

test("local and international Kenyan phone formats match the stored E.164 phone", () => {
  const storedPhone = "+254712345678";
  for (const input of ["0712 345 678", "254712345678", "+254712345678"]) {
    assert.ok(loginPhoneCandidates(input).includes(storedPhone), `${input} should match ${storedPhone}`);
  }
});

test("phone normalization keeps the existing login-attempt key behavior", () => {
  assert.equal(normalizeLoginPhone("0712 345 678"), "254712345678");
  assert.equal(normalizeLoginPhone("+254 712 345 678"), "254712345678");
});
