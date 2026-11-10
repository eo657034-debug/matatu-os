import assert from "node:assert/strict";
import test from "node:test";
import { blindIndexPhone, canonicalizePhone, decryptField, encryptField, isEncryptedField } from "./fieldCrypto.js";

test("encrypt/decrypt round-trips and the envelope never contains the plaintext", () => {
  const phone = "+254700000009";
  const enc = encryptField(phone);
  assert.ok(isEncryptedField(enc));
  assert.ok(!enc.includes("700000009"), "ciphertext must not leak the number");
  assert.equal(decryptField(enc), phone);
});

test("encryption is non-deterministic (random IV) but blind index is stable", () => {
  const phone = "+254712345678";
  assert.notEqual(encryptField(phone), encryptField(phone));
  assert.equal(blindIndexPhone(phone), blindIndexPhone(phone));
});

test("blind index matches across every phone formatting variant of one number", () => {
  assert.equal(blindIndexPhone("+254 712 345 678"), blindIndexPhone("254712345678"));
  assert.equal(blindIndexPhone("0712345678"), blindIndexPhone("+254712345678"));
  assert.equal(canonicalizePhone("0712345678"), "254712345678");
});

test("tampering with the ciphertext is detected and rejected", () => {
  const enc = encryptField("+254700000001");
  const [iv, tag] = enc.slice(3).split(".");
  const forgedData = Buffer.from("attacker-chosen-ciphertext").toString("base64");
  const tampered = `v1:${iv}.${tag}.${forgedData}`;
  assert.throws(() => decryptField(tampered));
});

test("legacy plaintext is passed through unchanged during the migration window", () => {
  assert.equal(isEncryptedField("+254700000000"), false);
  assert.equal(decryptField("+254700000000"), "+254700000000");
});
