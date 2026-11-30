import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, baseDispatch, makeRepo, pidAlive, setupHome, until, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let ctx: Ctx;
let jobs: typeof import("../../src/core/jobs.js");
let views: typeof import("../../src/core/views.js");
let store: typeof import("../../src/core/store.js");
let workers: typeof import("../../src/core/workers.js");
let scheduler: typeof import("../../src/core/scheduler.js");

beforeAll(async () => {
  setupHome(); // defaults: kimi max_concurrent 1, codex 2, ollama_cloud pool 3
  ctx =(await import("../../src/core/context.js")).getCtx();
  jobs = await import("../../src/core/jobs.js");
  views = await import("../../src/core/views.js");
  store = await import("../../src/core/store.js");
  workers = await import("../../src/core/workers.js");
  scheduler = await import("../../src/core/scheduler.js");
});

const sessions = () => path.join(process.env.TMPDIR ?? "/tmp", "orch-fake-sessions");

async function dispatchAndWait(worker: string, directive: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const repo = makeRepo(ADD_REPO);
  const d = await jobs.dispatchJob(ctx, baseDispatch(repo, worker, workOrder({ directive }), extra));
  const w = await views.waitJobs(ctx, { job_ids: [d.job_id], timeout_s: 90 });
  return { repo, d, w, round: store.getRound(ctx.db, d.job_id, store.latestRound(ctx.db, d.job_id)!.n)! };
}

describe("failure handling", () => {
  it("AC-4: a silent worker is terminated at the stall limit, classified stalled, with no orphan processes", async () => {
    const before = new Set(fs.existsSync(sessions()) ? fs.readdirSync(sessions()) : []);
    const { d, round } = await dispatchAndWait("codex", { scenario: "stall", spawn_child: true });
    expect(round.status).toBe("failed");
    expect(round.error_class).toBe("stalled");
    expect(store.getJob(ctx.db, d.job_id)!.status).toBe("failed");
    const pidFile = fs.readdirSync(sessions()).find((f) => f.startsWith("grandchild-") && !before.has(f));
    expect(pidFile).toBeDefined();
    const grandchild = Number(fs.readFileSync(path.join(sessions(), pidFile!), "utf8"));
    await until(() => !pidAlive(grandchild), 5000);
    expect(pidAlive(round.worker_pgid!)).toBe(false);
    const exit = JSON.parse(fs.readFileSync(path.join(ctx.loaded.home, "jobs", d.job_id, "round-1", "exit.json"), "utf8"));
    expect(exit.reason).toBe("stalled");
  });

  it("AC-5: a usage-limit error → rate_limited, the Ollama pool cools down, and alternatives are suggested", async () => {
    const { d, round } = await dispatchAndWait("glm", { scenario: "rate_limit" });
    expect(round.error_class).toBe("rate_limited");
    const cd = ctx.db.get<{ cooldown_until: string; cooldown_level: number }>("SELECT cooldown_until, cooldown_level FROM worker_state WHERE worker = 'pool:ollama_cloud'");
    expect(Date.parse(cd!.cooldown_until) - Date.now()).toBeGreaterThan(25 * 60_000); // 30 min, first level
    expect(cd!.cooldown_level).toBe(1);
    const view = (await views.getJobView(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(view.error).toMatchObject({ class: "rate_limited", suggested_workers: ["codex", "luna"] });
    const lw = (await workers.listWorkers(ctx)) as { workers: { id: string; available: boolean; reason: string | null }[] };
    expect(lw.workers.find((w) => w.id === "kimi")).toMatchObject({ available: false });
    expect(lw.workers.find((w) => w.id === "kimi")!.reason).toMatch(/cooling down.*pool ollama_cloud/);
    expect(lw.workers.find((w) => w.id === "codex")).toMatchObject({ available: true });
    // Dispatching to a cooled-down worker is refused with a structured error.
    const repo = makeRepo(ADD_REPO);
    await expect(jobs.dispatchJob(ctx, baseDispatch(repo, "kimi", workOrder()))).rejects.toMatchObject({ code: "worker_unavailable" });
    // revise_job may retry later: rate_limited is retryable; the job queues behind the cooldown.
    const rev = await jobs.reviseJob(ctx, { job_id: d.job_id, revision_order: "1. Retry the work order unchanged (`add.js:1`)." });
    expect(rev.status).toBe("queued");
    expect(views.jobBrief(ctx, store.getJob(ctx.db, d.job_id)!).blocked_by).toMatch(/^cooldown\(/);
    await jobs.cancelJob(ctx, d.job_id, "test cleanup");
    ctx.db.run("UPDATE worker_state SET cooldown_until = NULL WHERE worker = 'pool:ollama_cloud'");
  });

  it("budget_exhausted (HTTP 402) blocks the pool", async () => {
    const { round } = await dispatchAndWait("kimi", { scenario: "budget" });
    expect(round.error_class).toBe("budget_exhausted");
    const cd = ctx.db.get<{ last_error_class: string }>("SELECT last_error_class FROM worker_state WHERE worker = 'pool:ollama_cloud'");
    expect(cd!.last_error_class).toBe("budget_exhausted");
    ctx.db.run("UPDATE worker_state SET cooldown_until = NULL, cooldown_level = 0 WHERE worker = 'pool:ollama_cloud'");
  });

  it("FR-ERR-5: a crash before any file changed is retried once automatically", async () => {
    const { d, round } = await dispatchAndWait("codex", { scenario: "crash_once", edits: [{ path: "add.js", content: FIXED_ADD }] });
    expect(round.status).toBe("completed");
    expect(round.attempt).toBe(2);
    expect(fs.existsSync(path.join(ctx.loaded.home, "jobs", d.job_id, "round-1", "attempt-1", "stderr.log"))).toBe(true);
  });

  it("a repeated crash is classified worker_crash after the single retry", async () => {
    const { round } = await dispatchAndWait("glm", { scenario: "crash" });
    expect(round.error_class).toBe("worker_crash");
    expect(round.attempt).toBe(2);
  });

  it("the hard timeout terminates the round", async () => {
    const { round } = await dispatchAndWait("codex", { sleep_s: 30, edits: [{ path: "add.js", content: FIXED_ADD }] }, { timeout_min: 0.03 });
    expect(round.error_class).toBe("timeout");
  });

  it("cancel_job terminates a running worker", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { sleep_s: 60 } })));
    await until(() => store.getJob(ctx.db, d.job_id)!.status === "running", 15_000);
    await until(() => !!store.getRound(ctx.db, d.job_id, 1)!.worker_pgid, 5000);
    const res = await jobs.cancelJob(ctx, d.job_id, "user changed their mind");
    await until(() => store.getJob(ctx.db, d.job_id)!.status === "cancelled", 15_000);
    expect(["cancelled", "cancelling"]).toContain(res.status);
    const r = store.getRound(ctx.db, d.job_id, 1)!;
    expect(r.error_class).toBe("cancelled");
    expect(pidAlive(r.worker_pgid!)).toBe(false);
    const fin = await jobs.finalizeJob(ctx, { job_id: d.job_id, action: "discard" });
    expect(fin.action).toBe("discard");
  });

  it("a failing setup command ends the job as setup_failed", async () => {
    const repo = makeRepo({ ...ADD_REPO, ".orchestrator.yml": "setup:\n  - exit 7\n" });
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder()));
    await views.waitJobs(ctx, { job_ids: [d.job_id], timeout_s: 60 });
    const r = store.getRound(ctx.db, d.job_id, 1)!;
    expect(r.error_class).toBe("setup_failed");
    expect(fs.readFileSync(path.join(ctx.loaded.home, "jobs", d.job_id, "round-1", "setup.log"), "utf8")).toContain("exit 7");
    await expect(jobs.reviseJob(ctx, { job_id: d.job_id, revision_order: "1. retry" })).rejects.toMatchObject({ code: "not_retryable" });
  });

  it("FR-ERR-6: a runner that dies mid-round is detected and the round recovered", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { sleep_s: 4, edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    await until(() => !!store.getRound(ctx.db, d.job_id, 1)!.worker_pgid, 15_000);
    const r = store.getRound(ctx.db, d.job_id, 1)!;
    process.kill(r.runner_pid!, "SIGKILL"); // the runner dies; its worker is orphaned
    await until(() => !pidAlive(r.runner_pid!), 5000);
    const report = scheduler.tick(ctx);
    expect(report.orphaned).toEqual([{ job_id: d.job_id, n: 1 }]);
    expect(report.collected[0]).toMatchObject({ job_id: d.job_id, crash: true });
    await views.waitJobs(ctx, { job_ids: [d.job_id], timeout_s: 60 });
    const after = store.getRound(ctx.db, d.job_id, 1)!;
    expect(pidAlive(r.worker_pgid!)).toBe(false); // orphaned worker group was killed
    // No files changed before the crash, so FR-ERR-5 retried it and the retry completed.
    expect(after.attempt).toBe(2);
    expect(after.status).toBe("completed");
  });

  it("FR-EXE-5: jobs beyond a worker's concurrency limit queue FIFO and report blocked_by", async () => {
    const repoA = makeRepo(ADD_REPO);
    const repoB = makeRepo(ADD_REPO);
    const a = await jobs.dispatchJob(ctx, baseDispatch(repoA, "kimi", workOrder({ directive: { sleep_s: 3, edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    const b = await jobs.dispatchJob(ctx, baseDispatch(repoB, "kimi", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    expect(b.status).toBe("queued");
    expect(b.queue_position).toBeGreaterThanOrEqual(1);
    expect(views.jobBrief(ctx, store.getJob(ctx.db, b.job_id)!).blocked_by).toBe("limit(worker kimi)");
    const w = await views.waitJobs(ctx, { job_ids: [a.job_id, b.job_id], mode: "all", timeout_s: 90 });
    expect(w.done.map((x) => x.status)).toEqual(["needs_review", "needs_review"]);
    const ra = store.getRound(ctx.db, a.job_id, 1)!;
    const rb = store.getRound(ctx.db, b.job_id, 1)!;
    expect(Date.parse(rb.started_at!)).toBeGreaterThanOrEqual(Date.parse(ra.ended_at!) - 1500);
  });
});
