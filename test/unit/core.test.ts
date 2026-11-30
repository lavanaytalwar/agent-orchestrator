import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG_INPUT, deepMerge, effortFor, loadProjectConfig, parseConfig, priceFor, workerProfile } from "../../src/core/config.js";
import { SUSPEND_GAP_MS, WatchClock } from "../../src/runner/supervise.js";
import { Db, kvGet, kvSet } from "../../src/state/db.js";
import { applyCooldown, availability, cooldownOf, resetCooldown, suggestWorkers } from "../../src/core/routing.js";
import { tick, blockedBy, type Spawner } from "../../src/core/scheduler.js";
import { routingHints, workerStats, overheadByJob } from "../../src/core/stats.js";
import { budgetStatus } from "../../src/usage/budget.js";
import { computeCost, roundCost } from "../../src/usage/pricing.js";
import { extractBalance } from "../../src/usage/ollama.js";
import { newJobId, JOB_ID_RE } from "../../src/core/ids.js";
import { toErrorPayload, OrchError } from "../../src/core/errors.js";
import { fitPayload } from "../../src/mcp/output.js";
import { parseResetTime, summarizeEvent, newParseState } from "../../src/workers/adapter.js";
import { normalizeCommand, parseDuration, truncate, truncateHead } from "../../src/util/text.js";
import type { Ctx } from "../../src/core/context.js";
import { orchPaths } from "../../src/util/paths.js";
import { ROOT, tmpDir } from "../helpers/env.js";

describe("config (§16, FR-CFG-1/2/4)", () => {
  it("config/default.config.yaml mirrors the built-in defaults", () => {
    const yaml = YAML.parse(fs.readFileSync(path.join(ROOT, "config", "default.config.yaml"), "utf8"));
    expect(yaml).toEqual(JSON.parse(JSON.stringify(DEFAULT_CONFIG_INPUT)));
  });
  it("a missing file still works and validates", () => {
    const { config, warnings } = parseConfig({});
    expect(Object.keys(config.workers)).toEqual(["codex", "glm", "kimi", "luna"]);
    expect(config.limits.round_timeout_min).toBe(45);
    expect(warnings).toEqual([]);
  });
  it("adding a profile needs only config", () => {
    const { config } = parseConfig({ workers: { "glm-flash": { harness: "opencode", model: "ollama-cloud/glm-5.3-flash", pool: "ollama_cloud" } } });
    const p = workerProfile(config, "glm-flash")!;
    expect(p).toMatchObject({ harness: "opencode", enabled: true, max_concurrent: 1 });
    expect(priceFor(config, p)).toEqual([0.15, 0.03, 0.5]);
  });
  it("rejects invalid values with the offending path", () => {
    expect(() => parseConfig({ workers: { codex: { harness: "nope" } } })).toThrow(/workers\.codex\.harness/);
    expect(() => parseConfig({ routing: { default_worker: "ghost" } })).toThrow(ConfigError);
    expect(() => parseConfig({ workers: { x: { harness: "opencode", model: "m", pool: "missing" } } })).toThrow(/pool "missing"/);
    expect(() => parseConfig({ limits: { per_repo: 0 } })).toThrow(/limits\.per_repo/);
    expect(parseConfig({ routing: { ladder: { glm: ["ghost"] } } }).warnings[0]).toMatch(/ghost/);
  });
  it("deep-merges objects and replaces arrays", () => {
    expect(deepMerge({ a: { b: 1, c: [1] } }, { a: { c: [2] } })).toEqual({ a: { b: 1, c: [2] } });
  });
  it("loads and validates .orchestrator.yml", () => {
    const dir = tmpDir("proj");
    expect(loadProjectConfig(dir).file).toBeNull();
    fs.writeFileSync(path.join(dir, ".orchestrator.yml"), "checks:\n  - { name: test, cmd: npm test }\nprotected_paths: ['.github/**']\nallowed_workers: [glm]\n");
    expect(loadProjectConfig(dir).project).toMatchObject({ checks: [{ name: "test", cmd: "npm test" }], allowed_workers: ["glm"], network: false });
    fs.writeFileSync(path.join(dir, ".orchestrator.yml"), "bogus: 1\n");
    expect(() => loadProjectConfig(dir)).toThrow(/Invalid project config/);
  });
});

function memCtx(input: Record<string, unknown> = {}): Ctx {
  const home = tmpDir("unit");
  const { config } = parseConfig(input);
  return { db: new Db(path.join(home, "state.db")), loaded: { config, home, paths: orchPaths(home), file: null, warnings: [] } };
}

let jobN = 0;
function insertJob(ctx: Ctx, over: Record<string, unknown> = {}): string {
  const id = `j-261126-${(++jobN).toString(36).padStart(4, "a")}`;
  const now = new Date(Date.now() + jobN).toISOString();
  const row = {
    id, repo_root: "/repo", title: "t", category: "feature", tier: "S", mode: "implement", worker: "glm", model: "m", status: "queued", priority: 0,
    base_ref: "HEAD", base_commit: "abc", branch: `orch/${id}`, worktree: `/wt/${id}`, scope_json: "{}", checks_json: "[]", expectations_json: "[]",
    timeout_min: 45, routing_rationale: "r", pool: "ollama_cloud", created_at: now, updated_at: now, ...over,
  };
  const cols = Object.keys(row);
  ctx.db.run(`INSERT INTO jobs (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`, row as Record<string, string | number>);
  ctx.db.run("INSERT INTO rounds (job_id, n, kind, status) VALUES (?, 1, 'initial', ?)", [id, row.status === "queued" ? "queued" : String(row.status) === "running" ? "running" : "completed"]);
  return id;
}

describe("state store (§13, NFR-REL-4)", () => {
  it("migrates idempotently, runs WAL, nests transactions and rolls back", () => {
    const home = tmpDir("db");
    const a = new Db(path.join(home, "s.db"));
    const b = new Db(path.join(home, "s.db")); // second connection: migration is a no-op
    expect(a.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode).toBe("wal");
    a.tx(() => {
      a.run("INSERT INTO kv (key, value, updated_at) VALUES ('k', '1', 'now')");
      a.tx(() => a.run("UPDATE kv SET value = '2' WHERE key = 'k'"));
    });
    expect(b.get<{ value: string }>("SELECT value FROM kv WHERE key = 'k'")!.value).toBe("2");
    expect(() => a.tx(() => {
      a.run("UPDATE kv SET value = '3' WHERE key = 'k'");
      throw new Error("boom");
    })).toThrow("boom");
    expect(b.get<{ value: string }>("SELECT value FROM kv WHERE key = 'k'")!.value).toBe("2");
    kvSet(a, "x", { n: 1 });
    expect(kvGet(b, "x")).toEqual({ n: 1 });
    expect(kvGet(b, "x", -1)).toBeNull();
  });
});

describe("routing: hard filters, cooldowns, suggestions (§7, §12.5)", () => {
  let ctx: Ctx;
  beforeEach(() => {
    ctx = memCtx();
  });
  it("privacy, vision, allowed_workers and health are hard filters", () => {
    const c = ctx.loaded.config;
    const glm = workerProfile(c, "glm")!;
    const codex = workerProfile(c, "codex")!;
    expect(availability(ctx.db, c, codex, { privacy: "sensitive" }).available).toBe(false);
    expect(availability(ctx.db, c, glm, { privacy: "sensitive" }).available).toBe(true);
    expect(availability(ctx.db, c, glm, { privacy: "local_only" }).reasons[0]).toMatch(/local_only/);
    expect(availability(ctx.db, c, glm, { needsVision: true }).reasons[0]).toMatch(/vision/);
    expect(availability(ctx.db, c, glm, { project: { allowed_workers: ["codex"] } as never }).available).toBe(false);
    expect(availability(ctx.db, c, glm, { health: { ok: false, checks: [{ name: "auth", ok: false, detail: "no key" }], warnings: [], checked_at: "" } }).reasons[0]).toMatch(/auth: no key/);
  });
  it("cooldown: reset time when parsed, else 30 min × 2^(level−1) capped at 4 h; queue-full is 2 min; success resets the level", () => {
    const glm = workerProfile(ctx.loaded.config, "glm")!;
    const now = Date.parse("2026-11-26T00:00:00Z");
    const mins = (iso: string) => Math.round((Date.parse(iso) - now) / 60000);
    const rl = { errorClass: "rate_limited" as const, message: "x", scope: "pool" as const };
    expect(mins(applyCooldown(ctx.db, glm, rl, now).until)).toBe(30);
    expect(mins(applyCooldown(ctx.db, glm, rl, now).until)).toBe(60);
    expect(mins(applyCooldown(ctx.db, glm, rl, now).until)).toBe(120);
    expect(mins(applyCooldown(ctx.db, glm, rl, now).until)).toBe(240);
    expect(mins(applyCooldown(ctx.db, glm, rl, now).until)).toBe(240);
    expect(applyCooldown(ctx.db, glm, { ...rl, cooldownMin: 2 }, now).key).toBe("pool:ollama_cloud");
    expect(mins(applyCooldown(ctx.db, glm, { ...rl, cooldownMin: 2 }, now).until)).toBe(2);
    expect(mins(applyCooldown(ctx.db, glm, { ...rl, resetAt: "2026-11-26T03:00:00Z" }, now).until)).toBe(180);
    ctx.db.run("UPDATE worker_state SET cooldown_until = ? WHERE worker = 'pool:ollama_cloud'", ["2000-01-01T00:00:00Z"]);
    resetCooldown(ctx.db, glm);
    expect(cooldownOf(ctx.db, "pool:ollama_cloud").level).toBe(0);
  });
  it("a pool cooldown blocks both Ollama workers; suggestions follow the ladder", () => {
    const c = ctx.loaded.config;
    applyCooldown(ctx.db, workerProfile(c, "glm")!, { errorClass: "rate_limited", message: "x", scope: "pool" });
    expect(availability(ctx.db, c, workerProfile(c, "kimi")!).available).toBe(false);
    expect(suggestWorkers(ctx.db, c, "glm")).toEqual(["codex", "luna"]);
    ctx.db.run("DELETE FROM worker_state");
    expect(suggestWorkers(ctx.db, c, "glm")).toEqual(["kimi", "codex", "luna"]);
    expect(suggestWorkers(ctx.db, c, "codex")).toEqual(["kimi", "glm", "luna"]);
    expect(suggestWorkers(ctx.db, c, "luna")).toEqual(["codex", "kimi", "glm"]);
    expect(suggestWorkers(ctx.db, c, null, { privacy: "sensitive" })).toEqual(["glm", "kimi"]);
  });
  it("luna runs GPT-6 Luna at max effort and shares the ChatGPT plan's rate-limit cooldown with codex", () => {
    const c = ctx.loaded.config;
    const luna = workerProfile(c, "luna")!;
    expect(luna).toMatchObject({ harness: "codex", model: "gpt-6-luna" });
    expect(effortFor(luna, "S")).toBe("max");
    expect(effortFor(luna, null)).toBe("max");
    applyCooldown(ctx.db, workerProfile(c, "codex")!, { errorClass: "rate_limited", message: "x", scope: "worker" });
    expect(availability(ctx.db, c, luna).available).toBe(false);
    expect(availability(ctx.db, c, workerProfile(c, "glm")!).available).toBe(true);
    ctx.db.run("DELETE FROM worker_state");
    applyCooldown(ctx.db, workerProfile(c, "codex")!, { errorClass: "worker_crash", message: "x", scope: "worker" });
    expect(availability(ctx.db, c, luna).available).toBe(true);
    ctx.db.run("DELETE FROM worker_state");
  });
  it("budget: warn at 80 %, block at 100 % unless overridden", () => {
    const c = ctx.loaded.config;
    const id = insertJob(ctx, { status: "needs_review" });
    ctx.db.run("UPDATE rounds SET cost_usd = 50, started_at = ? WHERE job_id = ?", [new Date().toISOString(), id]);
    expect(budgetStatus(ctx.db, c, "ollama_cloud")).toMatchObject({ state: "warn", spent_usd: 50 });
    ctx.db.run("UPDATE rounds SET cost_usd = 61 WHERE job_id = ?", [id]);
    expect(budgetStatus(ctx.db, c, "ollama_cloud")!.state).toBe("blocked");
    expect(availability(ctx.db, c, workerProfile(c, "glm")!).reasons[0]).toMatch(/monthly budget/);
    expect(availability(ctx.db, c, workerProfile(c, "glm")!, { overrideBudget: true }).available).toBe(true);
    expect(availability(ctx.db, c, workerProfile(c, "codex")!).available).toBe(true);
  });
});

describe("scheduler admission (§12.2)", () => {
  it("respects per-worker, per-pool and per-repo limits, FIFO within priority, and cooldowns", () => {
    const ctx = memCtx({ pools: { ollama_cloud: { max_concurrent_requests: 3 } }, limits: { per_repo: 3 } });
    const spawned: string[] = [];
    const spawner: Spawner = (_h, id) => {
      spawned.push(id);
      return { pid: process.pid, started: null };
    };
    const k1 = insertJob(ctx, { worker: "kimi", repo_root: "/r1" });
    const k2 = insertJob(ctx, { worker: "kimi", repo_root: "/r2" });
    const g1 = insertJob(ctx, { worker: "glm", repo_root: "/r3" });
    const g2 = insertJob(ctx, { worker: "glm", repo_root: "/r4", priority: 5 });
    const g3 = insertJob(ctx, { worker: "glm", repo_root: "/r5" });
    const c1 = insertJob(ctx, { worker: "codex", repo_root: "/r1", pool: null });
    const r = tick(ctx, spawner);
    // kimi max 1; glm max 2 but the pool (3) is shared with kimi; priority 5 first.
    expect(r.started.map((s) => s.job_id)).toEqual([g2, k1, g1, c1]);
    expect(spawned).toEqual([g2, k1, g1, c1]);
    expect(blockedBy(ctx, ctx.db.get("SELECT * FROM jobs WHERE id = ?", [k2])!)).toBe("limit(worker kimi)");
    expect(blockedBy(ctx, ctx.db.get("SELECT * FROM jobs WHERE id = ?", [g3])!)).toMatch(/limit\((worker glm|pool ollama_cloud)\)/);
    // A cooldown keeps a job queued with blocked_by cooldown(...).
    const c2 = insertJob(ctx, { worker: "codex", repo_root: "/r9", pool: null });
    applyCooldown(ctx.db, workerProfile(ctx.loaded.config, "codex")!, { errorClass: "rate_limited", message: "x", scope: "worker" });
    expect(tick(ctx, spawner).started).toEqual([]);
    expect(blockedBy(ctx, ctx.db.get("SELECT * FROM jobs WHERE id = ?", [c2])!)).toMatch(/^cooldown\(/);
  });

  it("per-repo limit", () => {
    const ctx = memCtx({ limits: { per_repo: 1 } });
    insertJob(ctx, { worker: "codex", repo_root: "/same", pool: null });
    const b = insertJob(ctx, { worker: "codex", repo_root: "/same", pool: null });
    tick(ctx, () => ({ pid: process.pid, started: null }));
    expect(blockedBy(ctx, ctx.db.get("SELECT * FROM jobs WHERE id = ?", [b])!)).toBe("limit(repo)");
  });

  it("orphans: a dead runner without exit.json is collected in crash mode; a claimed-but-unspawned round is requeued", () => {
    const ctx = memCtx();
    const spawned: string[][] = [];
    const id = insertJob(ctx, { status: "running" });
    ctx.db.run("UPDATE rounds SET status = 'running', runner_pid = 999999, runner_started = 'x' WHERE job_id = ?", [id]);
    const r = tick(ctx, (_h, jid, _n, flags) => {
      spawned.push([jid, ...flags]);
      return { pid: process.pid, started: null };
    });
    expect(r.orphaned).toEqual([{ job_id: id, n: 1 }]);
    expect(spawned).toEqual([[id, "--collect", "--crash"]]);
    expect(ctx.db.get<{ status: string }>("SELECT status FROM jobs WHERE id = ?", [id])!.status).toBe("collecting");
    // A second failure during collection is final.
    ctx.db.run("UPDATE rounds SET runner_pid = 999998, runner_started = 'y' WHERE job_id = ?", [id]);
    tick(ctx, () => ({ pid: process.pid, started: null }));
    expect(ctx.db.get<{ status: string; error_class: string }>("SELECT status, error_class FROM rounds WHERE job_id = ?", [id])).toMatchObject({ status: "failed", error_class: "worker_crash" });
    const q = insertJob(ctx, { status: "preparing" });
    ctx.db.run("UPDATE rounds SET status = 'preparing', claimed_at = ? WHERE job_id = ?", [new Date(Date.now() - 120_000).toISOString(), q]);
    expect(tick(ctx, () => { throw new Error("spawn disabled"); }).requeued).toEqual([{ job_id: q, n: 1 }]);
  });
});

describe("stats and overhead (§7.5, FR-USE-7)", () => {
  it("first-pass acceptance per worker/category and measured overrides", () => {
    const ctx = memCtx();
    for (let i = 0; i < 5; i++) {
      const a = insertJob(ctx, { worker: "glm", status: "finalized" });
      ctx.db.run("INSERT INTO qa (job_id, n, verdict) VALUES (?, 1, ?)", [a, "accept"]);
      const b = insertJob(ctx, { worker: "kimi", status: "finalized" });
      ctx.db.run("INSERT INTO qa (job_id, n, verdict) VALUES (?, 1, ?)", [b, i < 2 ? "accept" : "revise"]);
      ctx.db.run("INSERT INTO mcp_calls (ts, tool, job_ids, result_chars, duration_ms) VALUES (?, 'get_job', ?, 4000, 5)", [new Date().toISOString(), a]);
    }
    const s = workerStats(ctx.db);
    expect(s.glm!.feature).toMatchObject({ jobs: 5, first_pass_acceptance: 1 });
    expect(s.kimi!.feature).toMatchObject({ jobs: 5, first_pass_acceptance: 0.4 });
    expect(routingHints(s, ctx.loaded.config)).toEqual([expect.objectContaining({ category: "feature", prefer: "glm", over: "kimi", gap: 0.6 })]);
    expect(overheadByJob(ctx.db)[0]).toMatchObject({ tool_calls: 1, approx_tokens: 1000 });
  });
});

describe("pricing, balance, ids, errors, output, utils", () => {
  it("prices: uncached input, cached and output (reasoning counts as output)", () => {
    expect(computeCost({ input: 1_000_000, cached: 0, output: 0, reasoning: 0 }, [1.4, 0.26, 4.4])).toBeCloseTo(1.4);
    expect(computeCost({ input: 1_000_000, cached: 1_000_000, output: 500_000, reasoning: 500_000 }, [1.4, 0.26, 4.4])).toBeCloseTo(0.26 + 4.4);
    const { config } = parseConfig({});
    const u = { input: 10, cached: 0, output: 0, reasoning: 0, costUsd: 0.5, costReported: true };
    expect(roundCost(u, workerProfile(config, "codex")!, config)).toEqual({ costUsd: 0, source: "plan" });
    expect(roundCost(u, workerProfile(config, "glm")!, config)).toEqual({ costUsd: 0.5, source: "reported" });
    expect(roundCost({ ...u, costReported: false }, workerProfile(config, "glm")!, config).source).toBe("price_table");
    expect(extractBalance({ balance: 12.5 })).toBe(12.5);
    expect(extractBalance({ data: { remaining_usd: "3.25" } })).toBe(3.25);
    expect(extractBalance({ nothing: true })).toBeNull();
  });
  it("job ids, error payloads, reset-time parsing", () => {
    for (let i = 0; i < 50; i++) expect(newJobId()).toMatch(JOB_ID_RE);
    const e = toErrorPayload(new OrchError("x", "what", "why", "next"), ["codex"]);
    expect(e.error).toEqual({ code: "x", what_happened: "what", likely_cause: "why", next_step: "next", suggested_workers: ["codex"] });
    expect(toErrorPayload(new Error("plain"), []).error.code).toBe("internal_error");
    const now = Date.parse("2026-11-26T00:00:00Z");
    expect(parseResetTime("Try again in 45 minutes.", now)).toBe("2026-11-26T00:45:00.000Z");
    expect(parseResetTime("try again in 1 day", now)).toBe("2026-11-27T00:00:00.000Z");
    expect(parseResetTime("resets at 2026-11-26T05:00:00Z", now)).toBe("2026-11-26T05:00:00.000Z");
    expect(parseResetTime("nothing", now)).toBeUndefined();
    expect(summarizeEvent({ kind: "command", command: "ls", status: "ok", exitCode: 0 })).toBe("command ok (exit 0): ls");
    expect(newParseState().usage.costReported).toBe(false);
  });
  it("fitPayload keeps results under the limit", () => {
    const big = { a: "x".repeat(100_000), list: Array.from({ length: 5000 }, (_, i) => ({ i, s: "y".repeat(20) })) };
    const fit = fitPayload(big, 32_000);
    expect(JSON.stringify(fit).length).toBeLessThanOrEqual(32_000);
    expect(fitPayload({ small: 1 })).toEqual({ small: 1 });
  });
  it("text helpers", () => {
    expect(normalizeCommand("  $ pnpm   test ")).toBe("pnpm test");
    expect(parseDuration("14d")).toBe(14 * 86400e3);
    expect(parseDuration("90m")).toBe(90 * 60e3);
    expect(() => parseDuration("soon")).toThrow();
    expect(truncate("abcdef", 3)).toMatch(/^abc… \[3 chars omitted\]$/);
    expect(truncateHead("abcdef", 3)).toMatch(/def$/);
  });
});

describe("latency: tier-scaled reasoning and the sleep-aware watchdog", () => {
  it("effortFor: an explicit effort wins, then effort_by_tier, then the profile default", () => {
    const { config } = parseConfig({});
    const codex = workerProfile(config, "codex")!;
    const glm = workerProfile(config, "glm")!;
    expect(effortFor(codex, "S")).toBe("medium");
    expect(effortFor(codex, "M")).toBe("medium");
    expect(effortFor(codex, "L")).toBe("high");
    expect(effortFor(glm, "S")).toBe("high");
    expect(effortFor(glm, "L")).toBe("max");
    expect(effortFor(glm, "S", "max")).toBe("max");
    expect(effortFor(codex, null)).toBe("high"); // no tier → the profile's effort
    expect(effortFor(glm, undefined)).toBe("max"); // no tier → the profile's variant
    const { config: custom } = parseConfig({ workers: { glm: { effort_by_tier: { S: "high" } } } });
    expect(effortFor(workerProfile(custom, "glm")!, "S")).toBe("high");
    expect(effortFor(workerProfile(custom, "glm")!, "M")).toBe("high"); // deep merge keeps M from the defaults
    expect(parseConfig({}).config.keep_awake).toBe(true);
    // No default tier runs at "low": S shares the M level.
    for (const w of Object.values(config.workers)) {
      expect(Object.values(w.effort_by_tier ?? {})).not.toContain("low");
      expect(w.effort_by_tier?.S).toBe(w.effort_by_tier?.M);
    }
  });

  it("WatchClock: idle and elapsed time stop counting while the machine sleeps", () => {
    const t0 = 1_000_000;
    const c = new WatchClock(t0);
    let now = t0;
    for (let i = 0; i < 8; i++) expect(c.tick((now += 250))).toBe(0);
    c.event(now); // the worker printed something at t0 + 2 s
    now += 250;
    expect(c.tick(now)).toBe(0);
    expect(c.idle(now)).toBe(250);
    // The lid closes for 20 minutes: the next tick arrives 20 min late.
    now += 20 * 60_000;
    const lost = c.tick(now);
    expect(lost).toBe(20 * 60_000 - 250);
    expect(c.idle(now)).toBe(500); // not 20 minutes: no false "stalled"
    expect(c.elapsed(now)).toBe(2_500); // 2.25 s before the sleep + the one tick it counts
    // A real hang still counts: no events, ticks keep arriving on time.
    for (let i = 0; i < 4 * 60; i++) c.tick((now += 250));
    expect(c.idle(now)).toBe(500 + 60_000);
    // A slow but not suspended tick (event-loop hiccup) is not treated as sleep.
    expect(c.tick((now += SUSPEND_GAP_MS))).toBe(0);
  });
});
