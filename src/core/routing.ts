import type { Config, ProjectConfig, WorkerProfile } from "./config.js";
import { allProfiles } from "./config.js";
import type { Db } from "../state/db.js";
import type { Health, ClassifiedError } from "../workers/adapter.js";
import type { Privacy } from "./types.js";
import { budgetStatus } from "../usage/budget.js";
import { kvGet } from "../state/db.js";
import type { PoolBalance } from "../usage/ollama.js";

export interface CooldownState {
  until: string | null;
  level: number;
  last_error_class: string | null;
}

export function poolKey(pool: string): string {
  return `pool:${pool}`;
}

/** Codex usage windows belong to the ChatGPT account, so every Codex-harness profile shares one rate-limit cooldown. */
export const CODEX_PLAN_KEY = "plan:chatgpt";

/** Cooldown keys shared with other profiles: the profile's pool, and the ChatGPT plan for Codex profiles. */
function sharedKeys(profile: WorkerProfile): string[] {
  return [...(profile.pool ? [poolKey(profile.pool)] : []), ...(profile.harness === "codex" ? [CODEX_PLAN_KEY] : [])];
}

export function cooldownOf(db: Db, key: string, now = Date.now()): CooldownState {
  const row = db.get<{ cooldown_until: string | null; cooldown_level: number | null; last_error_class: string | null }>(
    "SELECT cooldown_until, cooldown_level, last_error_class FROM worker_state WHERE worker = ?",
    [key],
  );
  const until = row?.cooldown_until && Date.parse(row.cooldown_until) > now ? row.cooldown_until : null;
  return { until, level: row?.cooldown_level ?? 0, last_error_class: row?.last_error_class ?? null };
}

/** Active cooldown on the worker or its pool, whichever ends later. */
export function activeCooldown(db: Db, profile: WorkerProfile, now = Date.now()): { until: string; key: string; cls: string | null } | null {
  const keys = [profile.id, ...sharedKeys(profile)];
  let best: { until: string; key: string; cls: string | null } | null = null;
  for (const k of keys) {
    const c = cooldownOf(db, k, now);
    if (c.until && (!best || Date.parse(c.until) > Date.parse(best.until))) best = { until: c.until, key: k, cls: c.last_error_class };
  }
  return best;
}

/**
 * Cooldown after rate_limited / budget_exhausted (FR-ERR-2, §12.5): the parsed reset
 * time when available, else 30 min × 2^(level−1) capped at 4 h. A full Ollama request
 * queue uses a fixed 2-minute cooldown.
 */
export function applyCooldown(db: Db, profile: WorkerProfile, cls: ClassifiedError, now = Date.now()): { key: string; until: string } {
  const key =
    cls.scope === "pool" && profile.pool ? poolKey(profile.pool)
    : profile.harness === "codex" && cls.errorClass === "rate_limited" ? CODEX_PLAN_KEY
    : profile.id;
  const prev = cooldownOf(db, key, now);
  const level = cls.cooldownMin ? prev.level : prev.level + 1;
  let until: number;
  if (cls.resetAt && Date.parse(cls.resetAt) > now) until = Date.parse(cls.resetAt);
  else if (cls.cooldownMin) until = now + cls.cooldownMin * 60_000;
  else until = now + Math.min(30 * 2 ** (Math.max(1, level) - 1), 240) * 60_000;
  const iso = new Date(until).toISOString();
  db.run(
    `INSERT INTO worker_state(worker, cooldown_until, cooldown_level, last_error_class, last_error_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(worker) DO UPDATE SET cooldown_until = excluded.cooldown_until, cooldown_level = excluded.cooldown_level,
       last_error_class = excluded.last_error_class, last_error_at = excluded.last_error_at`,
    [key, iso, level, cls.errorClass, new Date(now).toISOString()],
  );
  return { key, until: iso };
}

/** A successful round resets the backoff level (and clears an expired cooldown). */
export function resetCooldown(db: Db, profile: WorkerProfile): void {
  const keys = [profile.id, ...sharedKeys(profile)];
  for (const k of keys) {
    db.run("UPDATE worker_state SET cooldown_level = 0 WHERE worker = ? AND (cooldown_until IS NULL OR cooldown_until <= ?)", [k, new Date().toISOString()]);
  }
}

export interface RouteContext {
  project?: ProjectConfig | null;
  needsVision?: boolean;
  privacy?: Privacy;
  health?: Health | null;
  overrideBudget?: boolean;
}

export interface Availability {
  worker: string;
  available: boolean;
  reasons: string[];
  cooldown_until: string | null;
}

/** Hard filters (§7.1, FR-RTE-2, FR-RTE-7). Privacy never relaxes. */
export function availability(db: Db, config: Config, profile: WorkerProfile, ctx: RouteContext = {}): Availability {
  const reasons: string[] = [];
  if (!profile.enabled) reasons.push("disabled in config");
  if (ctx.health && !ctx.health.ok) {
    const bad = ctx.health.checks.find((c) => !c.ok);
    reasons.push(`health check failed: ${bad ? `${bad.name}: ${bad.detail}` : "unknown"}`);
  }
  const cd = activeCooldown(db, profile);
  if (cd) reasons.push(`cooling down until ${cd.until}${cd.cls ? ` after ${cd.cls}` : ""}${cd.key.startsWith("pool:") ? ` (pool ${cd.key.slice(5)})` : ""}`);
  if (profile.pool) {
    const b = budgetStatus(db, config, profile.pool);
    if (b?.state === "blocked" && !ctx.overrideBudget) {
      reasons.push(`monthly budget for ${profile.pool} reached ($${b.spent_usd.toFixed(2)} of $${b.monthly_usd}); needs the user's approval (override_budget)`);
    }
    const bal = kvGet<PoolBalance>(db, `balance:${profile.pool}`, 60 * 60_000);
    if (b && bal?.balance_usd !== null && bal?.balance_usd !== undefined && bal.balance_usd < b.min_balance_usd && !ctx.overrideBudget) {
      reasons.push(`${profile.pool} balance $${bal.balance_usd.toFixed(2)} is below the minimum $${b.min_balance_usd}`);
    }
  }
  if (ctx.project?.allowed_workers && !ctx.project.allowed_workers.includes(profile.id)) reasons.push("excluded by this project's allowed_workers");
  if (ctx.needsVision && !profile.capabilities.vision) reasons.push("no vision capability (images attached)");
  if (ctx.privacy === "sensitive" && profile.data_policy !== "no_training") {
    reasons.push(`privacy "sensitive" requires data_policy no_training (this worker: ${profile.data_policy})`);
  }
  if (ctx.privacy === "local_only" && profile.location !== "local") {
    reasons.push('privacy "local_only" requires a worker that runs on this machine');
  }
  return { worker: profile.id, available: reasons.length === 0, reasons, cooldown_until: cd?.until ?? null };
}

const COST_ORDER = ["codex", "glm", "kimi", "luna"];

/**
 * Available workers ranked for a reroute: the escalation ladder from `from` first
 * (§7.4), then the remaining available workers by marginal cost.
 */
export function suggestWorkers(db: Db, config: Config, from: string | null, ctx: RouteContext = {}): string[] {
  const profiles = allProfiles(config);
  const ok = new Set(profiles.filter((p) => availability(db, config, p, { ...ctx, health: null }).available).map((p) => p.id));
  const out: string[] = [];
  const ladder = from ? config.routing.ladder[from] ?? [] : [];
  for (const w of ladder) if (ok.has(w) && w !== from && !out.includes(w)) out.push(w);
  const rest = [...ok].filter((w) => w !== from && !out.includes(w));
  rest.sort((a, b) => (COST_ORDER.indexOf(a) === -1 ? 99 : COST_ORDER.indexOf(a)) - (COST_ORDER.indexOf(b) === -1 ? 99 : COST_ORDER.indexOf(b)));
  return [...out, ...rest];
}
