/**
 * The same flows as the other integration tests, but with the runner, MCP server and CLI
 * executed inside the test process, so their code is visible to coverage (NFR-MAINT-2).
 * Production always runs them as separate processes; see flow/mcp/cli tests for that.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ADD_REPO, EXPECTATIONS, FIXED_ADD, baseDispatch, git, makeRepo, setupHome, tmpDir, until, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";
import type { Spawner } from "../../src/core/scheduler.js";

let ctx: Ctx;
let jobs: typeof import("../../src/core/jobs.js");
let views: typeof import("../../src/core/views.js");
let store: typeof import("../../src/core/store.js");
let scheduler: typeof import("../../src/core/scheduler.js");
const running = new Set<Promise<unknown>>();

beforeAll(async () => {
  process.env.CODEX_HOME = tmpDir("codexhome");
  setupHome("", "stall_min: 0.08, kill_grace_s: 1, round_timeout_min: 5, check_timeout_min: 2, setup_timeout_min: 2");
  ctx = (await import("../../src/core/context.js")).getCtx();
  jobs = await import("../../src/core/jobs.js");
  views = await import("../../src/core/views.js");
  store = await import("../../src/core/store.js");
  scheduler = await import("../../src/core/scheduler.js");
  const { runRound } = await import("../../src/runner/runner.js");
  const { processStartTime } = await import("../../src/util/proc.js");
  // Run rounds in this process instead of spawning detached runners.
  const inProcess: Spawner = (_home, jobId, n, flags) => {
    const p = runRound(jobId, n, { collect: flags.includes("--collect"), crash: flags.includes("--crash") }).finally(() => running.delete(p));
    running.add(p);
    return { pid: process.pid, started: processStartTime(process.pid) };
  };
  const orig = scheduler.tick;
  vi.spyOn(scheduler, "tick").mockImplementation((c: Ctx, s?: Spawner) => orig(c, s ?? inProcess));
  // jobs.ts and views.ts import tick directly; route their calls through the in-process spawner too.
  vi.spyOn(scheduler, "spawnRunner").mockImplementation(inProcess);
});

async function settle(): Promise<void> {
  for (let i = 0; i < 100 && running.size; i++) await Promise.allSettled([...running]);
}

async function run(worker: string, directive: Record<string, unknown>, extra: Record<string, unknown> = {}, files: Record<string, string> = ADD_REPO, wo?: string) {
  const repo = makeRepo(files);
  const d = await jobs.dispatchJob(ctx, baseDispatch(repo, worker, wo ?? workOrder({ directive }), extra));
  scheduler.tick(ctx);
  await until(async () => {
    await settle();
    scheduler.tick(ctx);
    const j = store.getJob(ctx.db, d.job_id)!;
    return ["needs_review", "failed", "cancelled"].includes(j.status) && running.size === 0;
  }, 60_000, 100);
  return { repo, d, job: store.getJob(ctx.db, d.job_id)!, round: store.getRound(ctx.db, d.job_id, store.latestRound(ctx.db, d.job_id)!.n)! };
}

describe("in-process runner", () => {
  it("codex success, then revision and finalize", async () => {
    const { d, job } = await run("codex", { edits: [{ path: "add.js", content: "function add(a, b) { return b + a; }\nmodule.exports = { add };\n" }] });
    expect(job.status).toBe("needs_review");
    await jobs.reviseJob(ctx, { job_id: d.job_id, revision_order: "1. `add.js:1` — use `a + b`.\n```fake-worker\n" + JSON.stringify({ revision_edits: [{ path: "add.js", content: FIXED_ADD }] }) + "\n```" });
    scheduler.tick(ctx);
    await until(async () => {
      await settle();
      return store.getJob(ctx.db, d.job_id)!.status === "needs_review" && running.size === 0;
    }, 60_000, 100);
    expect(store.getRound(ctx.db, d.job_id, 2)!.session_id).toBe(store.getRound(ctx.db, d.job_id, 1)!.session_id);
    const fin = (await jobs.finalizeJob(ctx, { job_id: d.job_id })) as Record<string, unknown>;
    expect(fin.applied_files).toEqual(["add.js"]);
  });

  it("opencode invalid report → repair; denials; budget; rate limit", async () => {
    const a = await run("glm", { scenario: "invalid_then_repair", edits: [{ path: "add.js", content: FIXED_ADD }], try_commands: ["git push origin main"] });
    expect(a.round.report_valid).toBe(1);
    expect(JSON.parse(a.round.qa_brief_json!).sandbox_denials).toBe(1);
    const b = await run("kimi", { scenario: "budget" });
    expect(b.round.error_class).toBe("budget_exhausted");
    ctx.db.run("DELETE FROM worker_state");
    const c = await run("glm", { scenario: "rate_limit" });
    expect(c.round.error_class).toBe("rate_limited");
    ctx.db.run("DELETE FROM worker_state");
  });

  it("stall, crash-once retry, timeout", async () => {
    expect((await run("codex", { scenario: "stall" })).round.error_class).toBe("stalled");
    const crash = await run("glm", { scenario: "crash_once", edits: [{ path: "add.js", content: FIXED_ADD }] });
    expect(crash.round).toMatchObject({ attempt: 2, status: "completed" });
    expect((await run("codex", { sleep_s: 20 }, { timeout_min: 0.02 })).round.error_class).toBe("timeout");
  });

  it("setup with clone_dirs, copy_files and setup commands; protected paths", async () => {
    const files = {
      ...ADD_REPO,
      ".gitignore": "node_modules/\n.env.test\n",
      ".orchestrator.yml": "setup:\n  - echo setup-ran > setup-marker.txt\nclone_dirs: [node_modules]\ncopy_files: [.env.test]\nprotected_paths: ['README.md']\n",
    };
    const repo = makeRepo(files);
    fs.mkdirSync(path.join(repo, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(repo, ".env.test"), "X=1\n");
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ allow: ["add.js", "README.md"], directive: { edits: [{ path: "add.js", content: FIXED_ADD }, { path: "README.md", content: "x\n" }] } })));
    scheduler.tick(ctx);
    await until(async () => {
      await settle();
      return store.getJob(ctx.db, d.job_id)!.status === "needs_review" && running.size === 0;
    }, 60_000, 100);
    expect(fs.readFileSync(path.join(d.worktree, "node_modules", "dep", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(fs.readFileSync(path.join(d.worktree, ".env.test"), "utf8")).toBe("X=1\n");
    const setupLog = fs.readFileSync(path.join(ctx.loaded.home, "jobs", d.job_id, "round-1", "setup.log"), "utf8");
    expect(setupLog).toContain("clone_dirs: node_modules");
    expect(setupLog).toContain("copy_files: .env.test copied");
    const brief = JSON.parse(store.getRound(ctx.db, d.job_id, 1)!.qa_brief_json!);
    // setup-marker.txt was made by setup, not the worker: never committed, never a violation.
    expect(brief.scope_violations).toEqual([{ path: "README.md", reason: "protected" }]);
    expect(brief.files.map((f: { path: string }) => f.path).sort()).toEqual(["README.md", "add.js"]);
    expect(setupLog).toContain("excluded from checkpoints: setup-marker.txt");
    expect(git(repo, "ls-tree", "-r", "--name-only", d.branch)).not.toContain("setup-marker.txt");
    // run_checks neither commits it as a Claude fix nor deletes it as a check side effect.
    const checks = (await import("../../src/core/checksrun.js")).runChecksTool;
    const res = (await checks(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(res.fix_budget).toMatchObject({ lines: 0, files: 0 });
    expect(res.check_side_effects).toBeUndefined();
    expect(fs.existsSync(path.join(d.worktree, "setup-marker.txt"))).toBe(true);
    await jobs.finalizeJob(ctx, { job_id: d.job_id, action: "discard" });
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
  });

  it("orphan recovery with an exit record completes collection", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    await until(async () => {
      await settle();
      return store.getJob(ctx.db, d.job_id)!.status === "needs_review";
    }, 60_000, 100);
    // Pretend the runner died right after writing exit.json, before collecting.
    ctx.db.run("UPDATE rounds SET status = 'collecting', runner_pid = 999999, runner_started = 'gone', checkpoint_commit = NULL WHERE job_id = ? AND n = 1", [d.job_id]);
    ctx.db.run("UPDATE jobs SET status = 'collecting' WHERE id = ?", [d.job_id]);
    const report = scheduler.tick(ctx);
    expect(report.collected).toEqual([{ job_id: d.job_id, n: 1, crash: false }]);
    await settle();
    expect(store.getJob(ctx.db, d.job_id)!.status).toBe("needs_review");
  });
});

describe("in-process MCP server and CLI", () => {
  it("tools, prompts and resources over an in-memory transport", async () => {
    const { createServer } = await import("../../src/mcp/server.js");
    const server = createServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { data: JSON.parse(r.content[0]!.text) as Record<string, any>, isError: !!r.isError };
    };
    expect((await call("list_workers", { include_stats: true })).data.routing.measured_overrides).toEqual([]);
    const repo = makeRepo(ADD_REPO);
    const d = await call("dispatch_job", {
      worker: "codex", repo_path: repo, title: "Fix add()", category: "bugfix", tier: "S", work_order: workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } }),
      expectations: EXPECTATIONS, routing_rationale: "in-process mcp",
    });
    const id = d.data.job_id as string;
    scheduler.tick(ctx);
    const w = await call("wait_jobs", { job_ids: [id], timeout_s: 60 });
    await settle();
    expect(w.data.done[0].status).toBe("needs_review");
    expect((await call("get_job", { job_id: id, include: ["report", "qa_brief", "events_tail", "stderr_tail", "timeline", "prompt"] })).data.prompt.text).toContain("ORCHESTRATOR WORK ORDER");
    expect((await call("get_diff", { job_id: id, range: "round:1", stat_only: true })).data.stat.totals.files).toBe(1);
    expect((await call("run_checks", { job_id: id })).data.all_passed).toBe(true);
    expect((await call("run_checks", { repo_path: repo, extra: ["node -e 0"] })).data.all_passed).toBe(true);
    expect((await call("list_jobs", { status: "needs_review", repo_path: repo })).data.jobs[0].job_id).toBe(id);
    expect((await call("record_qa", { job_id: id, round: 1, verdict: "accept", gates: { G0: "pass" }, expectations: [], defects: [], notes: "ok" })).data.ok).toBe(true);
    const bad = await call("revise_job", { job_id: "j-000000-none", revision_order: "1. x" });
    expect(bad.isError).toBe(true);
    expect(bad.data.error.code).toBe("job_not_found");
    expect((await call("cancel_job", { job_id: id, reason: "done anyway" })).data.note).toMatch(/nothing is running/);
    expect((await call("finalize_job", { job_id: id, action: "branch" })).data.merge_command).toContain("git apply");
    const qa = await client.getPrompt({ name: "qa", arguments: { job_id: id } });
    expect((qa.messages[0]!.content as { text: string }).text).toContain("G4 code-review checklist");
    for (const r of ["work-order", "report", "qa-brief", "diff"]) {
      const res = await client.readResource({ uri: `orch://jobs/${id}/${r}` });
      expect((res.contents[0] as { text: string }).text.length).toBeGreaterThan(0);
    }
    await client.close();
  });

  it("CLI commands in-process", async () => {
    const { buildProgram } = await import("../../src/cli/orch.js");
    const outLines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
      outLines.push(String(s));
      return true;
    });
    try {
      for (const args of [["jobs"], ["jobs", "--json", "--status", "finalized"], ["stats"], ["stats", "--json"], ["workers"], ["gc", "--dry-run"], ["install", "--dry-run", "--settings"]]) {
        await buildProgram().exitOverride().parseAsync(["node", "orch", ...args]);
      }
      const id = store.getJob(ctx.db, ctx.db.get<{ id: string }>("SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1")!.id)!.id;
      for (const args of [["show", id], ["logs", id], ["logs", id, "--raw"], ["diff", id, "--stat"], ["wait", id, "--timeout", "5"]]) {
        await buildProgram().exitOverride().parseAsync(["node", "orch", ...args]);
      }
    } finally {
      spy.mockRestore();
    }
    const out = outLines.join("");
    expect(out).toContain("JOB");
    expect(out).toContain("Orchestration overhead");
    expect(out).toContain("[dry-run]");
  });

  it("doctor --contract smoke flow against the fakes", async () => {
    const { runContractSmoke } = await import("../../src/cli/doctor.js");
    const p = runContractSmoke(() => undefined);
    const res = await p;
    await settle();
    expect(res.map((r) => r.worker).sort()).toEqual(["codex", "glm", "kimi", "luna"]);
    // The fakes do not edit add.js for this work order, so the independent check fails — and is reported.
    for (const r of res) expect(r.detail).toMatch(/independent check|status/);
  });
});
