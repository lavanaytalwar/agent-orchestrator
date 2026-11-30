import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, ROOT, baseDispatch, git, makeRepo, setupHome, tmpDir, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let home: { home: string; configFile: string };
let ctx: Ctx;

function orch(...args: string[]): { out: string; code: number } {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, "dist", "cli.js"), ...args], {
      env: { ...process.env, ORCH_HOME: home.home, ORCH_CONFIG: home.configFile },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { out, code: 0 };
  } catch (err) {
    const e = err as { stdout: string; status: number };
    return { out: e.stdout, code: e.status };
  }
}

beforeAll(async () => {
  process.env.CODEX_HOME = tmpDir("codexhome"); // keep doctor off the real ~/.codex
  home = setupHome();
  ctx = (await import("../../src/core/context.js")).getCtx();
});

describe("orch CLI", () => {
  it("doctor (AC-13): every check passes or names an actionable fix; worker checks pass against the fakes", async () => {
    const { runDoctor } = await import("../../src/cli/doctor.js");
    const items = await runDoctor();
    for (const i of items.filter((x) => x.status !== "ok")) {
      expect(i.fix, `${i.name}: ${i.detail}`).toBeTruthy();
    }
    const get = (name: string) => items.find((i) => i.name === name);
    for (const n of ["node", "config", "state", "build", "git", "worktree root"]) expect(get(n)?.status, n).toBe("ok");
    for (const w of ["codex", "glm", "kimi"]) {
      expect(get(`${w}: binary`)?.status).toBe("ok");
      expect(get(`${w}: auth`)?.status).toBe("ok");
      expect(get(`${w}: model`)?.status).toBe("ok");
    }
    // The effective OpenCode permissions (defaults + generated rules) have no reachable ask.
    expect(get("glm: permissions:orch-worker")).toMatchObject({ status: "ok" });
    expect(get("glm: permissions:orch-reader")).toMatchObject({ status: "ok" });
    expect(get("ollama_cloud: api key")).toMatchObject({ status: "warn" });
  });

  it("jobs, show, logs, diff, stats and gc work against the shared state store", async () => {
    const jobs = await import("../../src/core/jobs.js");
    const views = await import("../../src/core/views.js");
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    const wait = orch("wait", d.job_id, "--timeout", "60");
    expect(wait.code).toBe(0);
    expect(JSON.parse(wait.out).done[0].status).toBe("needs_review");
    void views;
    expect(orch("jobs").out).toContain(d.job_id);
    expect(JSON.parse(orch("jobs", "--json").out).jobs[0].job_id).toBe(d.job_id);
    const show = JSON.parse(orch("show", d.job_id).out);
    expect(show.job.id).toBe(d.job_id);
    expect(show.timeline).toHaveLength(1);
    expect(orch("logs", d.job_id).out).toMatch(/session .*\n.*turn started/);
    expect(orch("logs", d.job_id, "--raw").out).toContain('"type":"thread.started"');
    expect(orch("diff", d.job_id).out).toContain("+function add(a, b) { return a + b; }");
    expect(orch("diff", d.job_id, "--stat").out).toMatch(/\+1 -1\s+add\.js/);
    await jobs.recordQa(ctx, { job_id: d.job_id, round: 1, verdict: "accept", gates: {}, expectations: [], defects: [], notes: "" });
    const stats = JSON.parse(orch("stats", "--json").out);
    expect(stats.stats.codex.bugfix).toMatchObject({ jobs: 1, first_pass_acceptance: 1 });
    await jobs.finalizeJob(ctx, { job_id: d.job_id, action: "branch", keep_worktree: false });
    // gc: backdate the finalize, dry-run lists it, a real run removes branch and artifacts but keeps the rows.
    ctx.db.run("UPDATE jobs SET finalized_at = '2000-01-01T00:00:00Z' WHERE id = ?", [d.job_id]);
    const dry = JSON.parse(orch("gc", "--dry-run").out);
    expect(dry.removed.map((r: { job_id: string }) => r.job_id)).toContain(d.job_id);
    const real = JSON.parse(orch("gc", "--older-than", "1d").out);
    expect(real.removed.find((r: { job_id: string }) => r.job_id === d.job_id)).toMatchObject({ branch_deleted: true, artifacts_removed: true });
    expect(git(repo, "branch", "--list", d.branch).trim()).toBe("");
    expect(fs.existsSync(path.join(home.home, "jobs", d.job_id))).toBe(false);
    expect(ctx.db.get<{ gc_at: string }>("SELECT gc_at FROM jobs WHERE id = ?", [d.job_id])!.gc_at).toBeTruthy();
    expect(ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM qa WHERE job_id = ?", [d.job_id])!.c).toBe(1);
  });

  it("install --dry-run describes the Claude Code setup without changing anything", () => {
    const res = orch("install", "--dry-run");
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/\[dry-run\]/);
    expect(res.out).toMatch(/additionalDirectories|already contains/);
  });
});
