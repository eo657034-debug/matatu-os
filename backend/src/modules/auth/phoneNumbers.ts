export function normalizeLoginPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  return digits;
}

export function loginPhoneCandidates(value: string): string[] {
  const normalizedPhone = normalizeLoginPhone(value);
  const digits = value.replace(/\D/g, "");
  return Array.from(new Set([
    value,
    normalizedPhone,
    digits ? `+${digits}` : "",
    normalizedPhone ? `+${normalizedPhone}` : ""
  ].filter(Boolean)));
}
