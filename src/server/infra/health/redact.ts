/** Lightweight redaction for local server logs and diagnostic snapshots (A118). */

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [/\b(X-Jarvy-Gate|X-Jarvy-Bridge|X-Pairing-Token|Authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]"],
  [/\b(jvy_pair_|sk-[A-Za-z0-9_-]*|ghp_|gho_|ghu_|github_pat_|xoxb-|xoxp-)[A-Za-z0-9._-]{6,}/g, "$1[REDACTED]"],
  [/\b(--(?:token|api-gate-key|storage-secret-key|recovery-key|password)\s+)[^\s]+/gi, "$1[REDACTED]"],
  [/(https?:\/\/[^:\s/]+:)[^@\s/]+(@)/gi, "$1[REDACTED]$2"],
  [/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
];

const MAX_MESSAGE_LEN = 1_500;

export function redactHealthText(input: string): string {
  let out = input.replace(/[\r\n]+/g, " ").trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out.length > MAX_MESSAGE_LEN ? `${out.slice(0, MAX_MESSAGE_LEN)}...` : out;
}

export function sanitizeMeta(raw?: Record<string, unknown>): Record<string, string | number | boolean> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 12) break;
    if (/secret|token|password|key|cookie|auth/i.test(k)) {
      out[k] = "[REDACTED]";
      count++;
      continue;
    }
    if (typeof v === "string") { out[k] = redactHealthText(v).slice(0, 240); count++; }
    else if (typeof v === "number" && Number.isFinite(v)) { out[k] = v; count++; }
    else if (typeof v === "boolean") { out[k] = v; count++; }
  }
  return count > 0 ? out : undefined;
}
