import type { PoolConfig } from "../core/config.js";
import { kvGet, kvSet, type Db } from "../state/db.js";
import { run } from "../util/proc.js";

/** Resolve `keychain:<service>` / `env:<VAR>` (default: $OLLAMA_API_KEY). Never logs the key. */
export async function resolveApiKey(spec: string | undefined): Promise<string | null> {
  if (spec?.startsWith("keychain:")) {
    if (process.platform !== "darwin") return process.env.OLLAMA_API_KEY ?? null;
    const service = spec.slice("keychain:".length);
    const res = await run("security", ["find-generic-password", "-s", service, "-w"], { timeoutMs: 5000 });
    if (res.code === 0 && res.stdout.trim()) return res.stdout.trim();
    return process.env.OLLAMA_API_KEY ?? null;
  }
  if (spec?.startsWith("env:")) return process.env[spec.slice(4)] ?? null;
  return process.env.OLLAMA_API_KEY ?? null;
}

/** Find the first numeric balance-like field in an API response. */
export function extractBalance(v: unknown, depth = 0): number | null {
  if (depth > 4 || v === null || v === undefined) return null;
  if (typeof v === "number") return depth === 0 ? v : null;
  if (typeof v === "string" && depth === 0 && /^\d+(\.\d+)?$/.test(v)) return Number(v);
  if (typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  for (const k of ["balance_usd", "balance", "remaining_usd", "remaining", "credits", "credit_balance", "amount"]) {
    const x = o[k];
    if (typeof x === "number") return x;
    if (typeof x === "string" && /^-?\d+(\.\d+)?$/.test(x)) return Number(x);
    if (x && typeof x === "object") {
      const inner = extractBalance(x, depth + 1);
      if (inner !== null) return inner;
    }
  }
  for (const x of Object.values(o)) {
    if (x && typeof x === "object") {
      const inner = extractBalance(x, depth + 1);
      if (inner !== null) return inner;
    }
  }
  return null;
}

export interface PoolBalance {
  configured: boolean;
  balance_usd: number | null;
  usage_24h: unknown;
  fetched_at: string | null;
  error?: string;
}

/**
 * Ollama balance and 24 h usage (FR-USE-3): `GET /api/balance` and `/api/usage?range=24h`
 * with a Bearer key, cached for 5 minutes. Failures never block anything.
 */
export async function poolBalance(db: Db, poolId: string, pool: PoolConfig, opts: { fresh?: boolean } = {}): Promise<PoolBalance> {
  const cacheKey = `balance:${poolId}`;
  if (!opts.fresh) {
    const cached = kvGet<PoolBalance>(db, cacheKey, 5 * 60_000);
    if (cached) return cached;
  }
  const key = await resolveApiKey(pool.api_key);
  if (!key) {
    const res: PoolBalance = { configured: false, balance_usd: null, usage_24h: null, fetched_at: null };
    kvSet(db, cacheKey, res);
    return res;
  }
  const get = async (url: string): Promise<unknown> => {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
    const text = await r.text();
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, 500);
    }
  };
  let res: PoolBalance;
  try {
    const [bal, usage] = await Promise.allSettled([get(pool.balance_url), get(pool.usage_url)]);
    res = {
      configured: true,
      balance_usd: bal.status === "fulfilled" ? extractBalance(bal.value) : null,
      usage_24h: usage.status === "fulfilled" ? summarizeUsage(usage.value) : null,
      fetched_at: new Date().toISOString(),
    };
    const errs = [bal, usage].filter((x) => x.status === "rejected").map((x) => String((x as PromiseRejectedResult).reason?.message ?? x));
    if (errs.length) res.error = errs.join("; ");
  } catch (err) {
    res = { configured: true, balance_usd: null, usage_24h: null, fetched_at: new Date().toISOString(), error: (err as Error).message };
  }
  kvSet(db, cacheKey, res);
  return res;
}

function summarizeUsage(v: unknown): unknown {
  const s = JSON.stringify(v);
  if (s && s.length <= 1500) return v;
  return { note: "usage response truncated", preview: s?.slice(0, 1500) };
}
