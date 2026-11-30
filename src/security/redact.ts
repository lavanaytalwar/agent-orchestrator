/**
 * Secret redaction (§15, NFR-SEC-4). Applied when writing logs/events to disk and
 * to every MCP tool output. Also used by the work-order linter (WO010) and the
 * `secret_like` red flag.
 */
export interface SecretPattern {
  kind: string;
  re: RegExp;
}

export const SECRET_PATTERNS: SecretPattern[] = [
  {
    kind: "private_key",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[A-Za-z0-9+/=\s\\]*)/g,
  },
  { kind: "anthropic_key", re: /sk-ant-[A-Za-z0-9_-]{10,}/g },
  { kind: "openai_key", re: /sk-[A-Za-z0-9_-]{20,}/g },
  { kind: "github_token", re: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { kind: "github_pat", re: /github_pat_[A-Za-z0-9_]{40,}/g },
  { kind: "aws_access_key", re: /AKIA[0-9A-Z]{16}/g },
  { kind: "slack_token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "bearer", re: /Bearer [A-Za-z0-9._~+/=-]{20,}/g },
];

export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0;
    out = out.replace(p.re, `[REDACTED:${p.kind}]`);
  }
  return out;
}

export interface SecretHit {
  kind: string;
  index: number;
}

export function findSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const p of SECRET_PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      hits.push({ kind: p.kind, index: m.index });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return hits;
}

/** Recursively redact every string in a JSON-like value. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
