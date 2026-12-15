// What may never reach a log, a ledger row or a dashboard: key material and API keys.
// Field names are matched first; arrays that look like a Solana keypair (64 bytes) are matched by shape.
const SECRET_FIELD = /(secret|private|keypair|seed|mnemonic|passphrase|api[_-]?key|token|authorization|password)/i;
const BYTE_ARRAY = /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g;

export function redactText(s: string): string {
  return s.replace(BYTE_ARRAY, "[redacted-bytes]");
}

export function redactValue(v: unknown, depth = 0): unknown {
  if (depth > 8) return "[deep]";
  if (typeof v === "string") return redactText(v);
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) {
    if (v.length >= 32 && v.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 255)) return "[redacted-bytes]";
    return v.map((x) => redactValue(x, depth + 1));
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SECRET_FIELD.test(k) ? "[redacted]" : redactValue(val, depth + 1);
    }
    return out;
  }
  return v;
}
