import path from "node:path";
import type { WorkerProfile } from "./config.js";
import type { Ctx } from "./context.js";
import type { Health } from "../workers/adapter.js";
import { adapterFor, resolveBinary } from "../workers/registry.js";
import { buildEnv } from "../security/env.js";
import { allProfiles } from "./config.js";
import { log } from "../util/log.js";

interface StateRow {
  health_json: string | null;
  health_at: string | null;
  binary_version: string | null;
  binary_path: string | null;
}

/** Environment used for workers and for preflight (so preflight sees what workers see). */
export function workerBaseEnv(passthrough: string[] = []): { env: Record<string, string>; refused: string[] } {
  const built = buildEnv({ passthrough });
  // Node-script CLIs (codex.js) need `node` on PATH even when the MCP host's PATH is minimal.
  const nodeDir = path.dirname(process.execPath);
  const parts = (built.env.PATH ?? "").split(path.delimiter);
  if (!parts.includes(nodeDir)) built.env.PATH = [...parts.filter(Boolean), nodeDir].join(path.delimiter);
  return built;
}

export function cachedHealth(ctx: Ctx, worker: string, maxAgeMs: number): Health | null {
  const row = ctx.db.get<StateRow>("SELECT health_json, health_at, binary_version, binary_path FROM worker_state WHERE worker = ?", [worker]);
  if (!row?.health_json || !row.health_at) return null;
  if (Date.now() - Date.parse(row.health_at) > maxAgeMs) return null;
  try {
    return JSON.parse(row.health_json) as Health;
  } catch {
    return null;
  }
}

/**
 * Preflight a worker profile (binary, version, auth; full mode adds models and
 * effective permissions) and cache the result in worker_state. Records binary
 * version changes so doctor can warn (NFR-MAINT-1).
 */
export async function checkHealth(ctx: Ctx, profile: WorkerProfile, opts: { quick?: boolean; maxAgeMs?: number } = {}): Promise<Health> {
  if (opts.maxAgeMs !== undefined) {
    const c = cachedHealth(ctx, profile.id, opts.maxAgeMs);
    if (c && (!opts.quick || c)) return c;
  }
  const bin = resolveBinary(profile);
  const env = workerBaseEnv().env;
  const health = await adapterFor(profile.harness).preflight(profile, bin.path, { env, quick: opts.quick });
  if (bin.warning) health.warnings.push(bin.warning);
  const prev = ctx.db.get<StateRow>("SELECT health_json, health_at, binary_version, binary_path FROM worker_state WHERE worker = ?", [profile.id]);
  const now = new Date().toISOString();
  let prevVersion: string | null = null;
  if (prev?.binary_version && health.version && prev.binary_version !== health.version) {
    prevVersion = prev.binary_version;
    health.warnings.push(
      `${profile.harness} version changed from ${prev.binary_version} to ${health.version}; re-run the contract tests (pnpm test:contract) and re-record fixtures if behaviour changed.`,
    );
  }
  ctx.db.run(
    `INSERT INTO worker_state(worker, health_json, health_at, binary_path, binary_version, prev_version, version_seen_at)
     VALUES (@w, @h, @at, @bp, @bv, @pv, @at)
     ON CONFLICT(worker) DO UPDATE SET health_json = @h, health_at = @at, binary_path = @bp,
       prev_version = COALESCE(@pv, worker_state.prev_version),
       version_seen_at = CASE WHEN worker_state.binary_version IS NOT @bv THEN @at ELSE worker_state.version_seen_at END,
       binary_version = @bv`,
    { w: profile.id, h: JSON.stringify(health), at: now, bp: health.binary ?? bin.path ?? null, bv: health.version ?? null, pv: prevVersion },
  );
  return health;
}

// ---------------------------------------------------------------------------
// Fast health for list_workers: stale-while-revalidate (latency)
// ---------------------------------------------------------------------------

/** A full preflight younger than this is served as is. */
export const HEALTH_FRESH_MS = 10 * 60_000;
/** An older passing result is still served at once (and refreshed in the background) up to this age. */
const HEALTH_STALE_OK_MS = 24 * 3600_000;
/** A failing result older than this is re-checked before answering, so a fix (e.g. a new login) shows at once. */
const HEALTH_FAIL_RECHECK_MS = 30_000;

const inflight = new Map<string, Promise<Health>>();

/** One preflight per worker at a time; concurrent callers share it. */
export function checkHealthShared(ctx: Ctx, profile: WorkerProfile): Promise<Health> {
  const running = inflight.get(profile.id);
  if (running) return running;
  const p = checkHealth(ctx, profile).finally(() => inflight.delete(profile.id));
  inflight.set(profile.id, p);
  return p;
}

function cachedWithAge(ctx: Ctx, worker: string): { health: Health; ageMs: number } | null {
  const row = ctx.db.get<StateRow>("SELECT health_json, health_at, binary_version, binary_path FROM worker_state WHERE worker = ?", [worker]);
  if (!row?.health_json || !row.health_at) return null;
  try {
    return { health: JSON.parse(row.health_json) as Health, ageMs: Date.now() - Date.parse(row.health_at) };
  } catch {
    return null;
  }
}

/**
 * Health for list_workers without making Claude wait for the probes (≈3.5 s cold): fresh results
 * are served as is; an older passing result is served at once while a refresh runs in the
 * background; failing, missing or very old results are checked now. `fresh` always checks now.
 */
export async function healthForListing(ctx: Ctx, profile: WorkerProfile, opts: { fresh?: boolean } = {}): Promise<Health> {
  if (opts.fresh) return checkHealthShared(ctx, profile);
  const c = cachedWithAge(ctx, profile.id);
  if (!c) return checkHealthShared(ctx, profile);
  if (c.ageMs <= HEALTH_FRESH_MS && (c.health.ok || c.ageMs <= HEALTH_FAIL_RECHECK_MS)) return c.health;
  if (!c.health.ok || c.ageMs > HEALTH_STALE_OK_MS) return checkHealthShared(ctx, profile);
  if (c.ageMs > HEALTH_FRESH_MS) {
    checkHealthShared(ctx, profile).catch((err) => log().warn({ worker: profile.id, err: (err as Error).message }, "background health refresh failed"));
  }
  return c.health;
}

/** Warm the health cache in the background (MCP server start), so the first list_workers is instant. */
export function warmHealth(ctx: Ctx): void {
  for (const p of allProfiles(ctx.loaded.config)) {
    if (!p.enabled) continue;
    const c = cachedWithAge(ctx, p.id);
    if (c && c.ageMs <= HEALTH_FRESH_MS && c.health.ok) continue;
    checkHealthShared(ctx, p).catch((err) => log().warn({ worker: p.id, err: (err as Error).message }, "health warm-up failed"));
  }
}
