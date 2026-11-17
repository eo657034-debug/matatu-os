/**
 * Everything the assistant sends to a model provider passes through here first.
 * Operators still see the real values in their own screens; the model only needs
 * enough context to reason ("phone ending 62"), never the number itself.
 */

const PHONE_PATTERN = /(?:\+?254|0)(?:7|1)\d{8}\b/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Bearer tokens, API keys and long hashes. Booking references (MAT-…) are
// shorter, so they survive and the assistant can still point at a ticket.
const SECRET_PATTERN = /\b[A-Za-z0-9_-]{40,}\b/g;
const COORDINATE_KEYS = new Set(["latitude", "longitude", "lat", "lng"]);
const MAX_TEXT = 8_000;
const MAX_ARRAY = 40;
const MAX_OBJECT_KEYS = 60;

export function redactText(input: string): string {
  const masked = input
    .replace(PHONE_PATTERN, (match) => `[phone ending ${match.slice(-2)}]`)
    .replace(EMAIL_PATTERN, (match) => `[email ending ${(match.split("@")[0] ?? "").slice(-2)}]`)
    .replace(SECRET_PATTERN, "[secret hidden]");
  return masked.length > MAX_TEXT ? `${masked.slice(0, MAX_TEXT)}\n[truncated]` : masked;
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number") return value;
  if (value === null || typeof value === "boolean") return value;
  if (depth >= 6) return "[nested data omitted]";
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => redactValue(item, depth + 1));
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_OBJECT_KEYS);
    return Object.fromEntries(entries.map(([key, item]) => {
      // Roughly 100 m of precision: enough to place a bus, not to track a person.
      if (COORDINATE_KEYS.has(key) && typeof item === "number") return [key, Number(item.toFixed(3))];
      return [key, redactValue(item, depth + 1)];
    }));
  }
  return "[unsupported]";
}

/** Serialises tool output for the model with phones, emails and secrets removed. */
export function redactJson(value: unknown): string {
  return redactText(JSON.stringify(redactValue(value, 0)));
}
