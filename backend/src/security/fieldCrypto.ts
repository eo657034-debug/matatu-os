import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { env } from "../config/env.js";

/**
 * Field-level encryption for the most sensitive identifier stored at rest: the
 * passenger/staff phone number. The raw column value is an authenticated AES-
 * 256-GCM envelope (`v1:<iv>.<tag>.<ciphertext>`), so a database dump never
 * reveals a phone number. Equality lookups use a deterministic blind index
 * (HMAC over a canonicalised phone), which reveals only "same number" without
 * exposing the number or requiring a reversible value in the index.
 *
 * Decryption is authenticated: any tampering with the envelope throws, so a
 * silently-corrupted PII value can never masquerade as a valid identity.
 */

const PREFIX = "v1:";

function deriveKey(info: string): Buffer {
  const master = Buffer.from(env.FIELD_ENCRYPTION_KEY, "utf8");
  return Buffer.from(hkdfSync("sha256", master, Buffer.from("matatu-os-field-encryption"), Buffer.from(info), 32));
}

const encryptionKey = () => deriveKey("field-encryption");
const indexKey = () => deriveKey("field-blind-index");

// Must stay consistent with the auth login normalisation: Kenyan local 0XXXX → 254XXXX.
export function canonicalizePhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("0")) return `254${digits.slice(1)}`;
  return digits;
}

export function isEncryptedField(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export function encryptField(plaintext: string, context = "phone"): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}.${tag.toString("base64")}.${ciphertext.toString("base64")}`;
}

export function decryptField(value: string, context = "phone"): string {
  if (!isEncryptedField(value)) return value; // legacy plaintext during/after migration window
  const [ivB64, tagB64, dataB64] = value.slice(PREFIX.length).split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Malformed encrypted field envelope");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivB64, "base64"));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

export function blindIndexPhone(value: string): string {
  return createHmac("sha256", indexKey()).update(canonicalizePhone(value)).digest("hex");
}
