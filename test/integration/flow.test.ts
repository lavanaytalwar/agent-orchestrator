import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, baseDispatch, git, makeRepo, setupHome, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let ctx: Ctx;
let mods: {
  jobs: typeof import("../../src/core/jobs.js");
  views: typeof import("../../src/core/views.js");
  checks: typeof import("../../src/core/checksrun.js");
  store: typeof import("../../src/core/store.js");
};

beforeAll(async () => {
  setupHome();
  const { getCtx } = await import("../../src/core/context.js");
  ctx = getCtx();
  mods = {
    jobs: await import("../../src/core/jobs.js"),
    views: await import("../../src/core/views.js"),
    checks: await import("../../src/core/checksrun.js"),
    store: await import("../../src/core/store.js"),
  };
});

async function waitDone(id: string, timeout = 60) {
  return mods.views.waitJobs(ctx, { job_ids: [id], mode: "all", timeout_s: timeout });
}

describe("end-to-end flow with the fake Codex worker (AC-1 shape)", () => {
  it("dispatch → run → QA brief → checks → record → finalize(apply) leaves uncommitted changes", async () => {
    const repo = makeRepo(ADD_REPO);
    const t0 = Date.now();
    const d = await mods.jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    expect(Date.now() - t0).toBeLessThan(3000); // NFR-PERF-1
    expect(d.job_id).toMatch(/^j-\d{6}-[a-z2-7]{4}$/);
    expect(d.branch).toBe(`orch/${d.job_id}`);
    expect(d.checks).toEqual(["wo-1"]);

    const w = await waitDone(d.job_id);
    expect(w.timed_out).toBe(false);
    expect(w.done[0]!.status).toBe("needs_review");

    const view = (await mods.views.getJobView(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(view.rounds[0].report_valid).toBe(true);
    expect(view.report.untrusted_worker_text).toContain('"status":"completed"');
    const brief = view.qa_brief;
    expect(brief.files).toEqual([expect.objectContaining({ path: "add.js", in_scope: true, added: 1, deleted: 1 })]);
    expect(brief.scope_violations).toEqual([]);
    expect(brief.report_mismatches).toEqual([]);
    expect(brief.footprint_vs_prediction).toMatchObject({ verdict: "ok" });
    expect(view.rounds[0].tokens).toMatchObject({ in: 12000, cached: 8000, out: 400 });
    expect(view.rounds[0].cost_usd).toBe(0); // Codex: $0 (plan)

    // Artifacts (FR-OBS-1)
    const rdir = path.join(ctx.loaded.home, "jobs", d.job_id, "round-1");
    for (const f of ["prompt.md", "events.jsonl", "stderr.log", "final.json", "exit.json", "diff.patch", "qa-brief.json", "status.json"]) {
      expect(fs.existsSync(path.join(rdir, f)), f).toBe(true);
    }
    const prompt = fs.readFileSync(path.join(rdir, "prompt.md"), "utf8");
    expect(prompt).toMatch(/^# ORCHESTRATOR WORK ORDER j-\d{6}-\w{4} · round 1 · mode implement/);
    expect(prompt).toContain("You are a worker agent executing a work order");
    expect(prompt).toContain("## Additional acceptance notes\n- E1 (behavior)");
    expect(prompt).not.toContain("E2 (footprint)"); // shared: false stays private
    expect(prompt).toContain("Your final message must be one JSON object; its schema is enforced.");

    const checks = (await mods.checks.runChecksTool(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(checks.all_passed).toBe(true);
    expect(checks.results[0]).toMatchObject({ name: "wo-1", status: "pass", exit_code: 0 });

    const qa = await mods.jobs.recordQa(ctx, {
      job_id: d.job_id, round: 1, verdict: "accept", gates: { G0: "pass", G1: "pass", G2: "pass", G3: "pass", G4: "pass", G5: "pass", G6: "pass" },
      expectations: [{ id: "E1", result: "met", evidence: "wo-1 passes" }], defects: [], notes: "clean",
    });
    expect(qa.ok).toBe(true);

    const before = git(repo, "status", "--porcelain");
    expect(before).toBe("");
    const fin = (await mods.jobs.finalizeJob(ctx, { job_id: d.job_id, action: "apply" })) as Record<string, any>;
    expect(fin.applied_files).toEqual(["add.js"]);
    expect(fs.readFileSync(path.join(repo, "add.js"), "utf8")).toBe(FIXED_ADD);
    expect(git(repo, "status", "--porcelain").trim()).toBe("M add.js"); // uncommitted, unstaged
    expect(git(repo, "log", "--oneline").trim().split("\n")).toHaveLength(1); // nothing committed
    expect(fs.existsSync(d.worktree)).toBe(false);
    expect(git(repo, "branch", "--list", d.branch).trim()).toBe("");
    expect(mods.store.getJob(ctx.db, d.job_id)!.status).toBe("finalized");
  });
});

describe("OpenCode fake worker: revision resumes the same session (AC-9)", () => {
  it("round 2 keeps the sessionID and gets its own checkpoint and diff", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await mods.jobs.dispatchJob(
      ctx,
      baseDispatch(repo, "glm", workOrder({ directive: { edits: [{ path: "add.js", content: "function add(a, b) { return b + a; }\nmodule.exports = { add };\n" }] } })),
    );
    expect((await waitDone(d.job_id)).done[0]!.status).toBe("needs_review");
    const r1 = mods.store.getRound(ctx.db, d.job_id, 1)!;
    expect(r1.session_id).toMatch(/^ses_fake/);
    expect(r1.cost_usd).toBeCloseTo(0.0095, 6); // reported by OpenCode (step costs)

    const rev = await mods.jobs.reviseJob(ctx, {
      job_id: d.job_id,
      revision_order: [
        "# Revision order",
        "## Defects (fix all; nothing else)",
        "1. **[minor] `add.js:1`** — Expected `a + b`; actual `b + a`. Required change: swap operands.",
        "```fake-worker",
        JSON.stringify({ revision_edits: [{ path: "add.js", content: FIXED_ADD }] }),
        "```",
      ].join("\n"),
    });
    expect(rev.round).toBe(2);
    expect(rev.resumes_session).toBe(r1.session_id);
    expect((await waitDone(d.job_id)).done[0]!.status).toBe("needs_review");
    const r2 = mods.store.getRound(ctx.db, d.job_id, 2)!;
    expect(r2.kind).toBe("revision");
    expect(r2.session_id).toBe(r1.session_id);
    expect(r2.checkpoint_commit).not.toBe(r1.checkpoint_commit);
    const inv = JSON.parse(fs.readFileSync(path.join(ctx.loaded.home, "jobs", d.job_id, "round-2", "invocation.json"), "utf8"));
    expect(inv.argv[inv.argv.indexOf("--session") + 1]).toBe(r1.session_id);
    const diff = (await mods.views.getDiffPage(ctx, { job_id: d.job_id, range: "round:2" })) as Record<string, any>;
    expect(diff.diff.untrusted_worker_text).toContain("-function add(a, b) { return b + a; }");
    expect(diff.diff.untrusted_worker_text).toContain("+function add(a, b) { return a + b; }");
    const log = git(repo, "log", "--format=%an|%s", d.branch);
    expect(log).toContain(`orch-glm|orch(${d.job_id}) round 2: glm`);
    expect(log).toContain(`orch-glm|orch(${d.job_id}) round 1: glm`);
    await mods.jobs.finalizeJob(ctx, { job_id: d.job_id, action: "discard" });
    expect(git(repo, "status", "--porcelain")).toBe("");
  });
});

describe("Claude QA fixes inside the fix budget (§9.5)", () => {
  it("commits edits as a qa_fix round by claude and reports budget usage", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await mods.jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: "function add(a, b) { return a - b; } // TODO\nmodule.exports = { add };\n" }] } })));
    await waitDone(d.job_id);
    const view = (await mods.views.getJobView(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(view.qa_brief.red_flags.some((f: { type: string }) => f.type === "todo_added")).toBe(true);
    fs.writeFileSync(path.join(d.worktree, "add.js"), FIXED_ADD); // Claude's fix in the worktree
    const res = (await mods.checks.runChecksTool(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(res.all_passed).toBe(true);
    expect(res.fix_budget).toMatchObject({ lines: 2, files: 1, exceeded: false, committed_round: 2 });
    const qa = (await mods.views.getDiffPage(ctx, { job_id: d.job_id, range: "qa" })) as Record<string, any>;
    expect(qa.stat.files).toEqual([expect.objectContaining({ path: "add.js" })]);
    expect(git(repo, "log", "-1", "--format=%an", d.branch).trim()).toBe("orch-claude");
    // Exceeding the budget (new module) is reported.
    fs.writeFileSync(path.join(d.worktree, "extra.js"), "module.exports = 1;\n");
    const qa2 = await mods.jobs.recordQa(ctx, { job_id: d.job_id, round: 1, verdict: "accept_with_fixes", gates: {}, expectations: [], defects: [], notes: "" });
    expect(qa2.fix_budget_exceeded).toBe(true);
    expect(qa2.fix_budget.new_files).toEqual(["extra.js"]);
    await mods.jobs.finalizeJob(ctx, { job_id: d.job_id, action: "discard" });
  });
});
