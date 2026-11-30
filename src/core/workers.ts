import type { Ctx } from "./context.js";
import { allProfiles, priceFor, type WorkerProfile } from "./config.js";
import { healthForListing } from "./health.js";
import { availability, cooldownOf, poolKey } from "./routing.js";
import { routingHints, workerStats } from "./stats.js";
import { budgetStatus } from "../usage/budget.js";
import { poolBalance } from "../usage/ollama.js";
import { forecastWindow, type QuotaSnapshot, type QuotaWindow } from "../workers/codex/quota.js";
import type { Health } from "../workers/adapter.js";

function quotaView(ctx: Ctx, profile: WorkerProfile, jobTimeoutMin: number) {
  // One ChatGPT plan backs every Codex profile: read the newest reading any of them recorded.
  const ids = allProfiles(ctx.loaded.config).filter((p) => p.harness === "codex").map((p) => p.id);
  if (!ids.includes(profile.id)) ids.push(profile.id);
  const inList = ids.map(() => "?").join(", ");
  const row = ctx.db.get<{ quota_json: string | null; quota_at: string | null }>(
    `SELECT quota_json, quota_at FROM worker_state WHERE worker IN (${inList}) AND quota_json IS NOT NULL ORDER BY quota_at DESC LIMIT 1`,
    ids,
  );
  if (!row?.quota_json) return null;
  let q: QuotaSnapshot;
  try {
    q = JSON.parse(row.quota_json) as QuotaSnapshot;
  } catch {
    return null;
  }
  const since = new Date(Date.now() - 7 * 86400e3).toISOString();
  const windows: Record<string, unknown>[] = [];
  let worst: string = "ok";
  for (const [name, w] of [["primary", q.primary], ["secondary", q.secondary]] as [string, QuotaWindow | null][]) {
    if (!w) continue;
    const readings = ctx.db.all<{ ts: string; used_percent: number }>(
      `SELECT ts, used_percent FROM quota_readings WHERE worker IN (${inList}) AND window_minutes = ? AND ts >= ? ORDER BY ts`,
      [...ids, w.window_minutes, since],
    );
    const f = forecastWindow(readings, w);
    // Would the tightest window run out within one job timeout?
    const hoursLeft = w.resets_at ? (w.resets_at * 1000 - Date.now()) / 3600e3 : null;
    const jobH = jobTimeoutMin / 60;
    const midJob = f.projected_percent !== null && hoursLeft !== null && hoursLeft > 0 && w.used_percent + ((f.projected_percent - w.used_percent) / hoursLeft) * Math.min(jobH, hoursLeft) >= 100;
    if (f.forecast === "exhausts_before_reset" || midJob) worst = "exhausts_before_reset";
    else if (f.forecast === "tight" && worst === "ok") worst = "tight";
    windows.push({
      window: name, window_minutes: w.window_minutes, used_percent: w.used_percent,
      resets_at: w.resets_at ? new Date(w.resets_at * 1000).toISOString() : null, forecast: f.forecast, projected_percent: f.projected_percent,
      ...(midJob ? { may_exhaust_mid_job: true } : {}),
    });
  }
  return {
    plan_type: q.plan_type, rate_limit_reached_type: q.rate_limit_reached_type, read_at: row.quota_at, windows, forecast: worst,
    ...(worst === "exhausts_before_reset" ? { rank_last: true } : {}),
    ...(q.plan_type === "free" ? { warning: "plan_type is free: paid-only models are refused" } : {}),
  };
}

function healthView(h: Health | null) {
  if (!h) return null;
  const failing = h.checks.filter((c) => !c.ok).map((c) => ({ check: c.name, detail: c.detail, fix: c.fix }));
  return {
    ok: h.ok, version: h.version ?? null, binary: h.binary ?? null, checked_at: h.checked_at,
    ...(failing.length ? { failing } : {}),
    ...(h.warnings.length ? { warnings: h.warnings } : {}),
  };
}

/**
 * list_workers (§14.2): availability after the hard filters, load, capabilities,
 * billing and prices, budgets, Codex quota forecasts, pool balance and measured stats.
 */
export async function listWorkers(ctx: Ctx, opts: { include_stats?: boolean; fresh?: boolean; repo_path?: string } = {}) {
  const { db, loaded } = ctx;
  const { config } = loaded;
  const profiles = allProfiles(config);
  const healths = await Promise.all(
    profiles.map((p) => (p.enabled ? healthForListing(ctx, p, { fresh: opts.fresh }).catch(() => null) : Promise.resolve(null))),
  );
  const stats = opts.include_stats ? workerStats(db) : null;
  const counts = (worker: string, statuses: string) =>
    db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM jobs WHERE worker = ? AND status IN (${statuses})`, [worker])?.c ?? 0;

  const workers = profiles.map((p, i) => {
    const health = healths[i] ?? null;
    const av = availability(db, config, p, { health });
    const prices = priceFor(config, p);
    const w: Record<string, unknown> = {
      id: p.id, harness: p.harness, model: p.model, ...(p.harness === "codex" ? { effort: p.effort ?? null } : { variant: p.variant ?? null }),
      ...(p.effort_by_tier ? { effort_by_tier: p.effort_by_tier } : {}),
      enabled: p.enabled, available: av.available, reason: av.reasons.length ? av.reasons.join("; ") : null, cooldown_until: av.cooldown_until,
      running: counts(p.id, "'preparing','running','collecting'"), queued: counts(p.id, "'queued'"), max: p.max_concurrent,
      capabilities: { vision: p.capabilities.vision, context_tokens: p.capabilities.context_tokens ?? null, structured_output: p.capabilities.structured_output },
      billing: p.harness === "codex" ? "chatgpt_plan ($0 per token inside the usage windows)" : `${p.pool ?? "provider"} credits`,
      prices_usd_per_mtok: prices ? { input: prices[0], cached: prices[1], output: prices[2] } : null,
      budget: p.pool ? budgetStatus(db, config, p.pool) : null,
      data_policy: p.data_policy, location: p.location, health: healthView(health),
    };
    if (p.harness === "codex") w.quota = quotaView(ctx, p, config.limits.round_timeout_min);
    if (stats) w.stats = { by_category: stats[p.id] ?? {} };
    return w;
  });

  const pools: Record<string, unknown> = {};
  for (const [id, pool] of Object.entries(config.pools)) {
    const inUse = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE pool = ? AND status IN ('preparing','running','collecting')", [id])?.c ?? 0;
    const bal = await poolBalance(db, id, pool).catch(() => null);
    const cd = cooldownOf(db, poolKey(id));
    pools[id] = {
      in_use: inUse, max: pool.max_concurrent_requests, cooldown_until: cd.until,
      balance_usd: bal?.balance_usd ?? null, balance_source: bal?.configured ? "ollama api" : "no API key configured (optional, FR-USE-3)",
      ...(bal?.usage_24h ? { usage_24h: bal.usage_24h } : {}), ...(bal?.error ? { balance_error: bal.error } : {}),
      budget: budgetStatus(db, config, id),
    };
  }
  const out: Record<string, unknown> = {
    workers,
    pools,
    routing: {
      default_worker: config.routing.default_worker, tiers: config.routing.tiers, priors: config.routing.priors, ladder: config.routing.ladder,
      auto_failover: config.routing.auto_failover,
    },
  };
  if (stats) (out.routing as Record<string, unknown>).measured_overrides = routingHints(stats, config);
  if (loaded.warnings.length) out.config_warnings = loaded.warnings;
  return out;
}
