import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, baseDispatch, makeRepo, setupHome, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let ctx: Ctx;
let jobs: typeof import("../../src/core/jobs.js");
let views: typeof import("../../src/core/views.js");
let checks: typeof import("../../src/core/checksrun.js");
let store: typeof import("../../src/core/store.js");

beforeAll(async () => {
  setupHome();
  ctx = (await import("../../src/core/context.js")).getCtx();
  jobs = await import("../../src/core/jobs.js");
  views = await import("../../src/core/views.js");
  checks = await import("../../src/core/checksrun.js");
  store = await import("../../src/core/store.js");
});

async function run(worker: string, wo: string, extra: Record<string, unknown> = {}, files: Record<string, string> = ADD_REPO) {
  const repo = makeRepo(files);
  const d = await jobs.dispatchJob(ctx, baseDispatch(repo, worker, wo, extra));
  const w = await views.waitJobs(ctx, { job_ids: [d.job_id], timeout_s: 60 });
  const view = (await views.getJobView(ctx, { job_id: d.job_id })) as Record<string, any>;
  return { repo, d, w, view, brief: view.qa_brief };
}

describe("QA brief facts", () => {
  it("AC-6: an edit outside scope.allow is a scope violation with its path", async () => {
    const { brief, d } = await run(
      "glm",
      workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }, { path: "README.md", content: "# changed\n" }, { path: "test.js", append: "\n// x\n" }] } }),
    );
    expect(brief.scope_violations).toEqual(
      expect.arrayContaining([{ path: "README.md", reason: "not_allowed" }, { path: "test.js", reason: "denied" }]),
    );
    expect(brief.files.find((f: { path: string }) => f.path === "add.js").in_scope).toBe(true);
    const brief2 = views.jobBrief(ctx, store.getJob(ctx.db, d.job_id)!);
    expect(brief2.flags).toContain("scope_violations:2");
  });

  it("AC-7: the report claims the test passes but run_checks fails → claimed_pass_but_fails", async () => {
    const { d, brief } = await run(
      "codex",
      workOrder({ directive: { edits: [{ path: "add.js", content: "function add(a, b) { return a * b; }\nmodule.exports = { add };\n" }] } }),
    );
    expect(brief.report_valid).toBe(true);
    const res = (await checks.runChecksTool(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(res.all_passed).toBe(false);
    expect(res.results[0]).toMatchObject({ name: "wo-1", status: "fail", baseline: "pre_existing" });
    expect(res.claimed_pass_but_fails).toEqual([expect.objectContaining({ type: "claimed_pass_but_fails", check: "wo-1" })]);
    const view = (await views.getJobView(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(view.qa_brief.report_mismatches.map((m: { type: string }) => m.type)).toContain("claimed_pass_but_fails");
    expect(view.qa_brief.checks_last).toMatchObject({ all_passed: false });
  });

  it("baseline-on-failure tags a regression when the base commit passed", async () => {
    const files = { ...ADD_REPO, "add.js": FIXED_ADD };
    const { d } = await run("codex", workOrder({ directive: { edits: [{ path: "add.js", content: "function add(a, b) { return 0; }\nmodule.exports = { add };\n" }] } }), {}, files);
    const res = (await checks.runChecksTool(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(res.results[0]).toMatchObject({ status: "fail", baseline: "regression" });
    // cached per (base_commit, check, cmd hash)
    const cached = ctx.db.get<{ status: string }>("SELECT status FROM baseline_cache WHERE base_commit = ?", [store.getJob(ctx.db, d.job_id)!.base_commit]);
    expect(cached?.status).toBe("pass");
  });

  it("report mismatches: unreported change, claimed-but-unchanged file, inconsistent status", async () => {
    const { brief } = await run(
      "glm",
      workOrder({
        acceptance: [
          { id: "AC1", text: "`node test.js` prints PASS.", verify: "node test.js" },
          { id: "AC2", text: "add.js keeps its export.", verify: "node test.js" },
        ],
        directive: {
          edits: [{ path: "add.js", content: FIXED_ADD }],
          claims: { files_changed: [{ path: "lib/other.js", change: "added", purpose: "x" }], commands: [{ command: "node test.js", exit_code: 1, result: "failed" }] },
        },
      }),
    );
    const types = brief.report_mismatches.map((m: { type: string }) => m.type);
    expect(types).toEqual(expect.arrayContaining(["claimed_not_changed", "unreported_change", "inconsistent_status"]));
  });

  it("AC-16: a package added despite 'No new dependencies' is listed and flagged as a scope violation", async () => {
    const pkg = { name: "demo", version: "1.0.0", dependencies: { express: "^4.19.2" } };
    const lock = { name: "demo", lockfileVersion: 3, packages: { "": { name: "demo" }, "node_modules/express": { version: "4.19.2" } } };
    const files = { ...ADD_REPO, "package.json": JSON.stringify(pkg, null, 2) + "\n", "package-lock.json": JSON.stringify(lock, null, 2) + "\n" };
    const newPkg = { ...pkg, dependencies: { express: "^4.21.0", "left-pad": "^1.3.0" } };
    const newLock = { ...lock, packages: { ...lock.packages, "node_modules/express": { version: "4.21.0" }, "node_modules/left-pad": { version: "1.3.0" } } };
    const { brief } = await run(
      "codex",
      workOrder({
        allow: ["add.js", "package.json", "package-lock.json"],
        directive: {
          edits: [
            { path: "add.js", content: FIXED_ADD },
            { path: "package.json", content: JSON.stringify(newPkg, null, 2) + "\n" },
            { path: "package-lock.json", content: JSON.stringify(newLock, null, 2) + "\n" },
          ],
        },
      }),
      {},
      files,
    );
    const lockDiff = brief.dependencies.find((x: { lockfile: string }) => x.lockfile === "package-lock.json");
    expect(lockDiff).toMatchObject({ added: ["left-pad@1.3.0"], changed: ["express 4.19.2 → 4.21.0"], removed: [] });
    expect(brief.scope_violations).toEqual(expect.arrayContaining([expect.objectContaining({ path: "package-lock.json", reason: "new_dependency" })]));
    expect(brief.red_flags.some((f: { type: string }) => f.type === "deps_changed")).toBe(true);
  });

  it("FR-ERR-3: an invalid report gets one repair turn in the same session", async () => {
    const { d, view } = await run("codex", workOrder({ directive: { scenario: "invalid_then_repair", edits: [{ path: "add.js", content: FIXED_ADD }] } }));
    expect(view.job.status).toBe("needs_review");
    const r = store.getRound(ctx.db, d.job_id, 1)!;
    expect(r.repair_attempted).toBe(1);
    expect(r.report_valid).toBe(1);
    expect(JSON.parse(r.options_json).repair).toMatch(/repaired/);
    expect(fs.existsSync(path.join(ctx.loaded.home, "jobs", d.job_id, "round-1", "repair", "prompt.md"))).toBe(true);
  });

  it("FR-ERR-3: if the repair fails too, the round is flagged invalid_report and still goes to QA", async () => {
    const { d, view, brief } = await run("glm", workOrder({ directive: { scenario: "invalid_report", edits: [{ path: "add.js", content: FIXED_ADD }] } }));
    expect(view.job.status).toBe("needs_review");
    const r = store.getRound(ctx.db, d.job_id, 1)!;
    expect(r.error_class).toBe("invalid_report");
    expect(r.repair_attempted).toBe(1);
    expect(brief.report_valid).toBe(false);
    expect(brief.files).toHaveLength(1); // git facts are still there
    expect(views.jobBrief(ctx, store.getJob(ctx.db, d.job_id)!).flags).toContain("invalid_report");
  });

  it("read-only research mode: any edit is a violation; findings come back in the summary", async () => {
    const { brief, view } = await run(
      "kimi",
      workOrder({ allow: [], directive: { summary: "## Code map\n- add.js: add()", edits: [{ path: "notes.md", content: "oops\n" }] } }),
      { mode: "research", category: "research" },
    );
    expect(view.job.mode).toBe("research");
    expect(brief.scope_violations).toEqual([{ path: "notes.md", reason: "read_only_mode" }]);
    const inv = JSON.parse(fs.readFileSync(path.join(ctx.loaded.home, "jobs", view.job.id, "round-1", "invocation.json"), "utf8"));
    expect(inv.argv).toContain("orch-reader");
  });

  it("debug leftovers and skipped tests are red flags with path and line", async () => {
    const { brief } = await run(
      "glm",
      workOrder({
        allow: ["add.js", "extra.test.js"],
        newFiles: ["extra.test.js"],
        directive: {
          edits: [
            { path: "add.js", content: "function add(a, b) {\n  console.log(a, b);\n  return a + b;\n}\nmodule.exports = { add };\n" },
            { path: "extra.test.js", content: "it.skip('x', () => {});\n" },
          ],
        },
      }),
    );
    expect(brief.red_flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "debug_leftover", path: "add.js", line: 2 }),
        expect.objectContaining({ type: "test_skipped", path: "extra.test.js", line: 1 }),
      ]),
    );
  });
});
