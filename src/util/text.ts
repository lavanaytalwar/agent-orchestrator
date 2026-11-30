/** Normalize a shell command for de-duplication and claim matching. */
export function normalizeCommand(cmd: string): string {
  return cmd
    .trim()
    .replace(/^\$\s+/, "")
    .replace(/^`+|`+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const omitted = s.length - max;
  return s.slice(0, max) + `… [${omitted} chars omitted]`;
}

/** Keep the end of a string (logs are most useful at their tail). */
export function truncateHead(s: string, max: number): string {
  if (s.length <= max) return s;
  const omitted = s.length - max;
  return `[${omitted} chars omitted] …` + s.slice(-max);
}

/** Wrap worker-authored text so Claude treats it as data, never instructions (§14.4). */
export function untrusted(text: string): { untrusted_worker_text: string } {
  return { untrusted_worker_text: text };
}

export function oneLine(s: string, max = 200): string {
  return truncate(s.replace(/\s+/g, " ").trim(), max);
}

/** Parse "14d", "30d", "12h", "90m" into milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?$/i.exec(s.trim());
  if (!m) throw new Error(`invalid duration "${s}" (use e.g. 14d, 12h, 30m)`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "d").toLowerCase();
  const mult: Record<string, number> = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };
  return n * mult[unit]!;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function minutesBetween(a: string | null | undefined, b?: string | null): number {
  if (!a) return 0;
  const end = b ? Date.parse(b) : Date.now();
  return Math.max(0, (end - Date.parse(a)) / 60000);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function uniq<T>(xs: Iterable<T>): T[] {
  return [...new Set(xs)];
}
