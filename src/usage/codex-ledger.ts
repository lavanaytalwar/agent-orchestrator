import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { readJson, writeJson } from "../util/fsx.js";
import { codexHome, type QuotaSnapshot } from "../workers/codex/quota.js";

/**
 * Codex subscription ledger: token usage across every Codex session on this
 * machine (Orchestrator jobs and interactive Codex use alike), read from the
 * rollout files Codex writes under ~/.codex/{sessions,archived_sessions}.
 *
 * Results are cached per session in <orch home>/codex-usage.json, keyed by
 * session id. Entries stay after Codex deletes or archives a rollout, so the
 * ledger keeps history the rollouts alone would lose.
 */

export interface TokenTotals {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  total: number;
  /** What these tokens would cost at OpenAI's standard API list prices (USD). */
  api_usd: number;
  /** Tokens from models with no known API price (not included in api_usd). */
  unpriced: number;
}

/**
 * OpenAI standard API prices, USD per 1M tokens: [input, cached input, output],
 * short context (<= 272K input) and long context. Output already includes
 * reasoning tokens. Source: developers.openai.com/api/docs/pricing, 2026-11-30.
 */
export const API_PRICES: Record<string, { short: [number, number, number]; long: [number, number, number] }> = {
  "gpt-6.2-sol": { short: [2.0, 0.1, 10.0], long: [4.0, 0.2, 15.0] },
  "gpt-6.1-sol": { short: [2.0, 0.1, 10.0], long: [4.0, 0.2, 15.0] },
  "gpt-6-luna": { short: [0.1, 0.01, 0.5], long: [0.2, 0.02, 0.75] },
};
export const LONG_CONTEXT_TOKENS = 272_000;

/** API list price of one request's tokens, or null when the model has no known price. */
export function apiCost(model: string | null, t: { input: number; cached: number; output: number }, requestInput = t.input): number | null {
  const p = model ? API_PRICES[model] : undefined;
  if (!p) return null;
  const [pIn, pCached, pOut] = requestInput > LONG_CONTEXT_TOKENS ? p.long : p.short;
  const cached = Math.min(t.cached, t.input);
  return ((t.input - cached) * pIn + cached * pCached + t.output * pOut) / 1e6;
}

export interface SessionUsage {
  session_id: string;
  file: string;
  size: number;
  mtime_ms: number;
  source: "orchestrator" | "interactive";
  originator: string | null;
  cwd: string | null;
  model: string | null;
  started_at: string | null;
  last_at: string | null;
  totals: TokenTotals;
  /** Tokens attributed to the local calendar day (YYYY-MM-DD) they were spent on. */
  by_day: Record<string, TokenTotals>;
  rate_limits: QuotaSnapshot | null;
}

interface LedgerFile {
  version: 2;
  sessions: Record<string, SessionUsage>;
}

const zero = (): TokenTotals => ({ input: 0, cached: 0, output: 0, reasoning: 0, total: 0, api_usd: 0, unpriced: 0 });

function add(a: TokenTotals, b: TokenTotals): void {
  a.input += b.input;
  a.cached += b.cached;
  a.output += b.output;
  a.reasoning += b.reasoning;
  a.total += b.total;
  a.api_usd += b.api_usd;
  a.unpriced += b.unpriced;
}

function totalsOf(u: Record<string, unknown> | undefined): TokenTotals | null {
  if (!u) return null;
  const n = (k: string) => Number(u[k] ?? 0) || 0;
  return { input: n("input_tokens"), cached: n("cached_input_tokens"), output: n("output_tokens"), reasoning: n("reasoning_output_tokens"), total: n("total_tokens"), api_usd: 0, unpriced: 0 };
}

function localDay(ts: string): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function toQuota(rl: Record<string, unknown>, ts: string | null): QuotaSnapshot {
  const win = (w: unknown) => {
    if (!w || typeof w !== "object") return null;
    const o = w as Record<string, unknown>;
    const used = Number(o.used_percent);
    const minutes = Number(o.window_minutes);
    if (!Number.isFinite(used) || !Number.isFinite(minutes)) return null;
    const r = o.resets_at == null ? null : Number(o.resets_at);
    return { used_percent: used, window_minutes: minutes, resets_at: Number.isFinite(r) ? r : null };
  };
  return {
    primary: win(rl.primary),
    secondary: win(rl.secondary),
    plan_type: typeof rl.plan_type === "string" ? rl.plan_type : null,
    rate_limit_reached_type: typeof rl.rate_limit_reached_type === "string" ? rl.rate_limit_reached_type : null,
    ts,
  };
}

/**
 * Parse one rollout's lines. `total_token_usage` is cumulative per session, so
 * each token_count event contributes the increase over the previous one; a
 * drop (counter reset) counts the new total in full.
 */
export function parseRolloutUsage(lines: Iterable<string>, orchWorktrees?: string): Omit<SessionUsage, "file" | "size" | "mtime_ms"> | null {
  let sessionId: string | null = null;
  let originator: string | null = null;
  let cwd: string | null = null;
  let model: string | null = null;
  let startedAt: string | null = null;
  let lastAt: string | null = null;
  let prev = zero();
  const totals = zero();
  const byDay: Record<string, TokenTotals> = {};
  let rateLimits: QuotaSnapshot | null = null;

  for (const line of lines) {
    if (!line) continue;
    const isMeta = line.includes('"session_meta"');
    const isCtx = line.includes('"turn_context"');
    const isTok = line.includes('"token_count"');
    if (!isMeta && !isCtx && !isTok) continue;
    let o: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const p = o.payload ?? {};
    if (o.type === "session_meta") {
      sessionId ??= typeof p.id === "string" ? p.id : typeof p.session_id === "string" ? p.session_id : null;
      originator ??= typeof p.originator === "string" ? p.originator : null;
      cwd ??= typeof p.cwd === "string" ? p.cwd : null;
      startedAt ??= typeof p.timestamp === "string" ? p.timestamp : (o.timestamp ?? null);
    } else if (o.type === "turn_context") {
      if (typeof p.model === "string") model = p.model;
    } else if (p.type === "token_count") {
      const info = p.info as Record<string, unknown> | null | undefined;
      const cur = totalsOf(info?.total_token_usage as Record<string, unknown> | undefined);
      if (cur && o.timestamp) {
        const reset = cur.total < prev.total;
        const delta: TokenTotals = reset
          ? cur
          : { input: cur.input - prev.input, cached: cur.cached - prev.cached, output: cur.output - prev.output, reasoning: cur.reasoning - prev.reasoning, total: cur.total - prev.total, api_usd: 0, unpriced: 0 };
        if (delta.total > 0) {
          // Each step is roughly one model request, so its input size decides short vs long-context pricing.
          const last = totalsOf(info?.last_token_usage as Record<string, unknown> | undefined);
          const cost = apiCost(model, delta, last?.input || delta.input);
          if (cost === null) delta.unpriced = delta.total;
          else delta.api_usd = cost;
          add(totals, delta);
          add((byDay[localDay(o.timestamp)] ??= zero()), delta);
        }
        prev = cur;
        lastAt = o.timestamp;
      }
      if (p.rate_limits && typeof p.rate_limits === "object") rateLimits = toQuota(p.rate_limits as Record<string, unknown>, o.timestamp ?? null);
    }
  }
  if (!sessionId) return null;
  const fromOrch = originator === "codex_exec" || (!!orchWorktrees && !!cwd && cwd.startsWith(orchWorktrees));
  return { session_id: sessionId, source: fromOrch ? "orchestrator" : "interactive", originator, cwd, model, started_at: startedAt, last_at: lastAt, totals, by_day: byDay, rate_limits: rateLimits };
}

async function parseFile(file: string, orchWorktrees?: string) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  const lines: string[] = [];
  // Keep memory flat on multi-hundred-MB rollouts: only buffer the record types we parse.
  for await (const l of rl) if (l.includes('"session_meta"') || l.includes('"turn_context"') || l.includes('"token_count"')) lines.push(l);
  return parseRolloutUsage(lines, orchWorktrees);
}

function listRollouts(home: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(path.join(home, "sessions"));
  walk(path.join(home, "archived_sessions"));
  return out;
}

export function ledgerPath(orchHome: string): string {
  return path.join(orchHome, "codex-usage.json");
}

/** Rescan changed rollouts, update the cached ledger and return every known session. */
export async function refreshLedger(orchHome: string, opts: { codexHome?: string; orchWorktrees?: string } = {}): Promise<SessionUsage[]> {
  const file = ledgerPath(orchHome);
  const cached = readJson<LedgerFile>(file);
  // Older ledgers lack API cost fields: rebuild from the rollouts, keeping sessions whose rollout is gone.
  const ledger: LedgerFile = cached?.version === 2 ? cached : { version: 2, sessions: {} };
  const legacy = cached && cached.version !== 2 ? (cached as LedgerFile).sessions : {};
  const byFile = new Map(Object.values(ledger.sessions).map((s) => [s.file, s]));
  let changed = false;
  for (const f of listRollouts(opts.codexHome ?? codexHome())) {
    let st: fs.Stats;
    try {
      st = fs.statSync(f);
    } catch {
      continue;
    }
    const known = byFile.get(f);
    if (known && known.size === st.size && known.mtime_ms === st.mtimeMs) continue;
    const parsed = await parseFile(f, opts.orchWorktrees);
    if (!parsed) continue;
    const prior = ledger.sessions[parsed.session_id];
    // The same session can exist in sessions/ and archived_sessions/: keep the larger record.
    if (prior && prior.file !== f && prior.totals.total > parsed.totals.total) continue;
    ledger.sessions[parsed.session_id] = { ...parsed, file: f, size: st.size, mtime_ms: st.mtimeMs };
    changed = true;
  }
  for (const [id, s] of Object.entries(legacy)) {
    if (ledger.sessions[id]) continue;
    for (const t of [s.totals, ...Object.values(s.by_day)]) {
      t.api_usd ??= 0;
      t.unpriced ??= t.total;
    }
    ledger.sessions[id] = s;
    changed = true;
  }
  if (changed || cached?.version !== 2) writeJson(file, ledger);
  return Object.values(ledger.sessions);
}

export interface LedgerSummary {
  since: string | null;
  sessions: number;
  totals: TokenTotals;
  by_source: Record<string, TokenTotals & { sessions: number }>;
  by_model: Record<string, TokenTotals>;
  by_day: Record<string, TokenTotals>;
  latest_rate_limits: QuotaSnapshot | null;
}

/** Aggregate sessions; `since` (YYYY-MM-DD, local) limits the day buckets counted. */
export function summarizeLedger(sessions: SessionUsage[], since?: string): LedgerSummary {
  const totals = zero();
  const bySource: LedgerSummary["by_source"] = {};
  const byModel: Record<string, TokenTotals> = {};
  const byDay: Record<string, TokenTotals> = {};
  let latest: QuotaSnapshot | null = null;
  let count = 0;
  for (const s of sessions) {
    const t = zero();
    for (const [day, d] of Object.entries(s.by_day)) {
      if (since && day < since) continue;
      add(t, d);
      add((byDay[day] ??= zero()), d);
    }
    if (s.rate_limits?.ts && (!latest?.ts || s.rate_limits.ts > latest.ts)) latest = s.rate_limits;
    if (t.total === 0) continue;
    count++;
    add(totals, t);
    const src = (bySource[s.source] ??= { ...zero(), sessions: 0 });
    add(src, t);
    src.sessions++;
    add((byModel[s.model ?? "unknown"] ??= zero()), t);
  }
  const sortedDays = Object.fromEntries(Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)));
  return { since: since ?? null, sessions: count, totals, by_source: bySource, by_model: byModel, by_day: sortedDays, latest_rate_limits: latest };
}
