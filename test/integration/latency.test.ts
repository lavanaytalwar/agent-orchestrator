import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, baseDispatch, makeRepo, setupHome, until, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let ctx: Ctx;
let jobs: typeof import("../../src/core/jobs.js");
let views: typeof import("../../src/core/views.js");
let store: typeof import("../../src/core/store.js");
let health: typeof import("../../src/core/health.js");
let config: typeof import("../../src/core/config.js");

beforeAll(async () => {
  setupHome();
  ctx = (await import("../../src/core/context.js")).getCtx();
  jobs = await import("../../src/core/jobs.js");
  views = await import("../../src/core/views.js");
  store = await import("../../src/core/store.js");
  health = await import("../../src/core/health.js");
  config = await import("../../src/core/config.js");
});

const ALL_GATES = { G0: "pass", G1: "pass", G2: "pass", G3: "pass", G4: "pass", G5: "pass", G6: "pass" } as const;
const invocation = (jobId: string) => JSON.parse(fs.readFileSync(path.join(ctx.loaded.home, "jobs", jobId, "round-1", "invocation.json"), "utf8")) as { argv: string[] };

describe("latency", () => {
  it("reasoning level follows the tier unless the dispatch sets effort", async () => {
    const fix = { edits: [{ path: "add.js", content: FIXED_ADD }] };
    const s = await jobs.dispatchJob(ctx, baseDispatch(makeRepo(ADD_REPO), "codex", workOrder({ directive: fix })));
    const m = await jobs.dispatchJob(ctx, baseDispatch(makeRepo(ADD_REPO), "glm", workOrder({ directive: fix }), { tier: "M" }));
    const x = await jobs.dispatchJob(ctx, baseDispatch(makeRepo(ADD_REPO), "kimi", workOrder({ directive: fix }), { effort: "max" }));
    expect([s.effort, m.effort, x.effort]).toEqual(["medium", "high", "max"]);
    await views.waitJobs(ctx, { job_ids: [s.job_id, m.job_id, x.job_id], timeout_s: 90 });
    expect(invocation(s.job_id).argv).toContain('model_reasoning_effort="medium"');
    const mArgv = invocation(m.job_id).argv;
    expect(mArgv[mArgv.indexOf("--variant") + 1]).toBe("high");
    const xArgv = invocation(x.job_id).argv;
    expect(xArgv[xArgv.indexOf("--variant") + 1]).toBe("max");
    for (const id of [s.job_id, m.job_id, x.job_id]) await jobs.finalizeJob(ctx, { job_id: id, action: "discard" });
  });

  it("a stalled round whose code was QA'd and accepted can be applied (no redo, no manual merge)", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { scenario: "stall" } })));
    await views.waitJobs(ctx, { job_ids: [d.job_id], timeout_s: 90 });
    const job = store.getJob(ctx.db, d.job_id)!;
    expect(job.status).toBe("failed");
    await expect(jobs.finalizeJob(ctx, { job_id: d.job_id, action: "apply" })).rejects.toMatchObject({ code: "invalid_state" });

    // The finished change sits in the worktree (here written as Claude's QA fix).
    fs.writeFileSync(path.join(job.worktree, "add.js"), FIXED_ADD);
    await jobs.recordQa(ctx, { job_id: d.job_id, round: 1, verdict: "revise", gates: ALL_GATES, expectations: [], defects: [], notes: "not yet" });
    await expect(jobs.finalizeJob(ctx, { job_id: d.job_id, action: "apply" })).rejects.toMatchObject({ code: "invalid_state" });

    await jobs.recordQa(ctx, { job_id: d.job_id, round: 1, verdict: "accept_with_fixes", gates: ALL_GATES, expectations: [], defects: [], notes: "stalled at report time; code complete" });
    const fin = (await jobs.finalizeJob(ctx, { job_id: d.job_id, action: "apply" })) as { applied_files: string[] };
    expect(fin.applied_files).toEqual(["add.js"]);
    expect(fs.readFileSync(path.join(repo, "add.js"), "utf8")).toBe(FIXED_ADD);
  });

  it("list_workers health: a stale passing result is served at once and refreshed in the background", async () => {
    const codex = config.workerProfile(ctx.loaded.config, "codex")!;
    const first = await health.checkHealth(ctx, codex);
    expect(first.ok).toBe(true);
    const stale = new Date(Date.now() - 20 * 60_000).toISOString();
    ctx.db.run("UPDATE worker_state SET health_at = ? WHERE worker = 'codex'", [stale]);

    const served = await health.healthForListing(ctx, codex);
    expect(served.checked_at).toBe(first.checked_at); // answered from cache, no probe awaited
    await until(() => ctx.db.get<{ health_at: string }>("SELECT health_at FROM worker_state WHERE worker = 'codex'")!.health_at !== stale, 15_000);
  });

  it("list_workers health: a failing cached result is re-checked before answering", async () => {
    const codex = config.workerProfile(ctx.loaded.config, "codex")!;
    const at = new Date(Date.now() - 60_000).toISOString();
    const failing = { ok: false, checks: [{ name: "auth", ok: false, detail: "Not logged in" }], warnings: [], checked_at: at };
    ctx.db.run("UPDATE worker_state SET health_json = ?, health_at = ? WHERE worker = 'codex'", [JSON.stringify(failing), at]);
    const h = await health.healthForListing(ctx, codex);
    expect(h.ok).toBe(true); // the fake CLI is logged in: the fix shows up immediately
    expect(h.checked_at).not.toBe(at);
  });
});
