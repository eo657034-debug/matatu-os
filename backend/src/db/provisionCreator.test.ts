import assert from "node:assert/strict";
import test from "node:test";
import { maskPhone, normalizeKenyanPhone, validateCreatorPassword } from "./provisionCreator.js";

test("normalizes valid Kenyan mobile numbers and rejects invalid numbers", () => {
  assert.equal(normalizeKenyanPhone("0712 345 678"), "254712345678");
  assert.equal(normalizeKenyanPhone("+254 712-345-678"), "254712345678");
  assert.throws(() => normalizeKenyanPhone("0712 345"));
});

test("requires a long password and masks the provisioned phone in output", () => {
  assert.doesNotThrow(() => validateCreatorPassword("Correct-Horse-Battery"));
  assert.throws(() => validateCreatorPassword("short"));
  assert.equal(maskPhone("254712345678"), "+254*****5678");
});
