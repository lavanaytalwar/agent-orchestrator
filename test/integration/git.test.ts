import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, baseDispatch, git, makeRepo, setupHome, tmpDir, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let ctx: Ctx;
let jobs: typeof import("../../src/core/jobs.js");
let views: typeof import("../../src/core/views.js");
let store: typeof import("../../src/core/store.js");

beforeAll(async () => {
  setupHome();
  ctx = (await import("../../src/core/context.js")).getCtx();
  jobs = await import("../../src/core/jobs.js");
  views = await import("../../src/core/views.js");
  store = await import("../../src/core/store.js");
});

async function done(id: string) {
  return views.waitJobs(ctx, { job_ids: [id], timeout_s: 60 });
}

function sha(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Hash of every file under the repo (excluding .git internals except the index). */
function treeFingerprint(repo: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.name === ".git") continue;
      if (e.isDirectory()) walk(p);
      else out[path.relative(repo, p)] = sha(p);
    }
  };
  walk(repo);
  out[".git/index"] = sha(path.join(repo, ".git", "index"));
  return out;
}

describe("workspace isolation and finalize", () => {
  it("AC-12: a dirty tree with untracked files — the worker sees them; the user's tree and index stay byte-identical", async () => {
    const repo = makeRepo(ADD_REPO);
    fs.writeFileSync(path.join(repo, "README.md"), "# demo (edited, uncommitted)\n");
    fs.writeFileSync(path.join(repo, "notes.txt"), "untracked notes\n");
    git(repo, "add", "README.md"); // staged change too
    fs.writeFileSync(path.join(repo, "README.md"), "# demo (edited again, unstaged)\n");
    const before = treeFingerprint(repo);
    const indexMtime = fs.statSync(path.join(repo, ".git", "index")).mtimeMs;

    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    expect(d.base_commit).not.toBe(git(repo, "rev-parse", "HEAD").trim()); // synthetic snapshot commit
    await done(d.job_id);
    // The worker's worktree contains the user's uncommitted state.
    expect(fs.readFileSync(path.join(d.worktree, "README.md"), "utf8")).toBe("# demo (edited again, unstaged)\n");
    expect(fs.readFileSync(path.join(d.worktree, "notes.txt"), "utf8")).toBe("untracked notes\n");
    // The user's checkout is untouched while the job ran.
    expect(treeFingerprint(repo)).toEqual(before);
    expect(fs.statSync(path.join(repo, ".git", "index")).mtimeMs).toBe(indexMtime);

    // Finalize applies only the job's change on top of the dirty tree.
    const fin = (await jobs.finalizeJob(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(fin.applied_files).toEqual(["add.js"]);
    expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("# demo (edited again, unstaged)\n");
    expect(fs.readFileSync(path.join(repo, "add.js"), "utf8")).toBe(FIXED_ADD);
    expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("README.md"); // index untouched by apply
  });

  it("AC-10: apply with conflicting local edits is refused, nothing is applied, branch mode works", async () => {
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "glm", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    await done(d.job_id);
    const mine = "function add(a, b) { return Number(a) - Number(b); }\nmodule.exports = { add };\n";
    fs.writeFileSync(path.join(repo, "add.js"), mine);
    fs.writeFileSync(path.join(repo, "README.md"), "# mine\n");
    const before = treeFingerprint(repo);
    await expect(jobs.finalizeJob(ctx, { job_id: d.job_id, action: "apply" })).rejects.toMatchObject({
      code: "apply_conflicts",
      details: expect.objectContaining({ conflicts: ["add.js"] }),
      next_step: expect.stringContaining("branch"),
    });
    expect(treeFingerprint(repo)).toEqual(before); // all-or-nothing
    expect(store.getJob(ctx.db, d.job_id)!.status).toBe("needs_review");
    const br = (await jobs.finalizeJob(ctx, { job_id: d.job_id, action: "branch" })) as Record<string, any>;
    expect(br.branch).toBe(d.branch);
    expect(br.merge_command).toBe(`git diff --binary ${d.base_commit} ${d.branch} | git apply`);
    expect(git(repo, "branch", "--list", d.branch).trim()).toContain(d.branch);
    expect(fs.existsSync(d.worktree)).toBe(false);
  });

  it("AC-15: drift on a file the job also changed — reported, checks run on a preview, apply only if they pass", async () => {
    // Far enough apart that the two edits don't share diff context.
    const filler = Array.from({ length: 8 }, (_, i) => `// note ${i}`).join("\n");
    const file = (header: string, op: string) => `${header}\n${filler}\nfunction add(a, b) { return a ${op} b; }\nmodule.exports = { add };\n`;
    const repo = makeRepo({ ...ADD_REPO, "add.js": file("// header", "-") });
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: file("// header", "+") }] } })));
    await done(d.job_id);
    // The user commits an unrelated change to the same file (top line) after dispatch.
    fs.writeFileSync(path.join(repo, "add.js"), file("// header v2", "-"));
    git(repo, "commit", "-qam", "user change");
    const fin = (await jobs.finalizeJob(ctx, { job_id: d.job_id })) as Record<string, any>;
    expect(fin.drift).toMatchObject({ commits_since_base: 1, overlapping_files: ["add.js"] });
    expect(fin.preview).toMatchObject({ ok: true, checks: [{ name: "wo-1", status: "pass" }] });
    expect(fs.readFileSync(path.join(repo, "add.js"), "utf8")).toBe(file("// header v2", "+"));
  });

  it("AC-15: when the preview checks fail, nothing is applied", async () => {
    const repo = makeRepo({ ...ADD_REPO, "add.js": "// header\n\nfunction add(a, b) { return a - b; }\nmodule.exports = { add };\n" });
    const d = await jobs.dispatchJob(
      ctx,
      baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: "// header\n\nfunction add(a, b) { return a + b; }\nmodule.exports = { add };\n" }] } })),
    );
    await done(d.job_id);
    // The user's new commit breaks the export that the test relies on.
    fs.writeFileSync(path.join(repo, "add.js"), "// header\n\nfunction add(a, b) { return a - b; }\nmodule.exports = {};\n");
    git(repo, "commit", "-qam", "user breaks export");
    const before = treeFingerprint(repo);
    await expect(jobs.finalizeJob(ctx, { job_id: d.job_id })).rejects.toMatchObject({ code: "preview_failed" });
    expect(treeFingerprint(repo)).toEqual(before);
  });

  it("chained jobs: base_ref job:<id> starts from the parent's latest checkpoint", async () => {
    const repo = makeRepo(ADD_REPO);
    const a = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    await done(a.job_id);
    const b = await jobs.dispatchJob(
      ctx,
      baseDispatch(repo, "codex", workOrder({ allow: ["README.md"], directive: { edits: [{ path: "README.md", content: "# docs\n" }] } }), { base_ref: `job:${a.job_id}` }),
    );
    expect(b.base_commit).toBe(store.getRound(ctx.db, a.job_id, 1)!.checkpoint_commit);
    await done(b.job_id);
    expect(fs.readFileSync(path.join(b.worktree, "add.js"), "utf8")).toBe(FIXED_ADD);
    const view = (await views.getJobView(ctx, { job_id: b.job_id })) as Record<string, any>;
    expect(view.qa_brief.files.map((f: { path: string }) => f.path)).toEqual(["README.md"]);
  });

  it("review mode reviews another job's checkpoint read-only", async () => {
    const repo = makeRepo(ADD_REPO);
    const a = await jobs.dispatchJob(ctx, baseDispatch(repo, "glm", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    await done(a.job_id);
    const r = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ allow: [], directive: { summary: "LGTM" } }), { mode: "review", review_of: a.job_id, category: "review" }));
    await done(r.job_id);
    const prompt = fs.readFileSync(path.join(ctx.loaded.home, "jobs", r.job_id, "round-1", "prompt.md"), "utf8");
    expect(prompt).toContain(`git diff ${a.base_commit}..${store.getRound(ctx.db, a.job_id, 1)!.checkpoint_commit}`);
    expect(prompt).toContain("tests that would fail without the change");
    const inv = JSON.parse(fs.readFileSync(path.join(ctx.loaded.home, "jobs", r.job_id, "round-1", "invocation.json"), "utf8"));
    expect(inv.argv.slice(3, 5)).toEqual(["--sandbox", "read-only"]);
    await expect(jobs.finalizeJob(ctx, { job_id: r.job_id, action: "apply" })).rejects.toMatchObject({ code: "invalid_state" });
  });
});

describe("dispatch guards", () => {
  it("AC-14: local_only is refused without touching anything; sensitive excludes codex (plan_settings)", async () => {
    const repo = makeRepo(ADD_REPO);
    const count = () => ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs")!.c;
    const n0 = count();
    await expect(jobs.dispatchJob(ctx, baseDispatch(repo, "glm", workOrder(), { privacy: "local_only" }))).rejects.toMatchObject({
      code: "privacy_refused",
      likely_cause: expect.stringContaining("None of the configured workers runs on this machine"),
    });
    await expect(jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder(), { privacy: "sensitive" }))).rejects.toMatchObject({
      code: "worker_unavailable",
      what_happened: expect.stringContaining("no_training"),
    });
    expect(count()).toBe(n0);
    const ok = await jobs.dispatchJob(ctx, baseDispatch(repo, "glm", workOrder({ directive: {} }), { privacy: "sensitive" }));
    expect(ok.job_id).toBeTruthy();
    await done(ok.job_id);
  });

  it("images need a vision worker (glm is text-only)", async () => {
    const repo = makeRepo({ ...ADD_REPO, "mock.png": "png" });
    await expect(jobs.dispatchJob(ctx, baseDispatch(repo, "glm", workOrder(), { images: [path.join(repo, "mock.png")] }))).rejects.toMatchObject({ code: "worker_unavailable" });
  });

  it("lint errors block dispatch and nothing is created; force records it", async () => {
    const repo = makeRepo(ADD_REPO);
    const bad = workOrder().replace(/## Stop conditions[\s\S]*$/, "").replace("`add.js`: exports", "`src/missing.ts`: exports");
    const err = (await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", bad)).catch((e) => e)) as { code: string; details: { lint: { errors: { rule: string }[] } } };
    expect(err.code).toBe("lint_failed");
    expect(err.details.lint.errors.map((e) => e.rule).sort()).toEqual(["WO001", "WO004"]);
    const forced = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", bad, { force: true }));
    expect(forced.warnings.join(" ")).toMatch(/force/);
    await done(forced.job_id);
  });

  it("NFR-REL-2: retrying with the same idempotency_key never creates a duplicate job", async () => {
    const repo = makeRepo(ADD_REPO);
    const a = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: {} }), { idempotency_key: "k-123" }));
    const b = await jobs.dispatchJob(ctx, baseDispatch(repo, "codex", workOrder({ directive: {} }), { idempotency_key: "k-123" }));
    expect(b.job_id).toBe(a.job_id);
    expect(b.idempotent_replay).toBe(true);
    expect(ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE idempotency_key = 'k-123'")!.c).toBe(1);
    await done(a.job_id);
  });

  it("FR-GIT-7: a non-git directory fails with guidance; init_git creates a repo with an empty first commit", async () => {
    const dir = fs.realpathSync(tmpDir("plain"));
    for (const [p, c] of Object.entries(ADD_REPO)) fs.writeFileSync(path.join(dir, p), c);
    await expect(jobs.dispatchJob(ctx, baseDispatch(dir, "codex", workOrder()))).rejects.toMatchObject({
      code: "not_a_repo",
      next_step: expect.stringContaining("init_git"),
    });
    expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
    const d = await jobs.dispatchJob(ctx, baseDispatch(dir, "codex", workOrder({ directive: { edits: [{ path: "add.js", content: FIXED_ADD }] } }), { init_git: true }));
    expect(git(dir, "log", "--format=%s").trim()).toBe("Initial commit");
    await done(d.job_id);
    // The untracked files were part of the snapshot the worker saw.
    expect(fs.existsSync(path.join(d.worktree, "test.js"))).toBe(true);
  });

  it("AC-8 (OpenCode): git push, git commit and curl are denied by the generated rules; the repo is unchanged", async () => {
    const repo = makeRepo(ADD_REPO);
    const headBefore = git(repo, "rev-parse", "HEAD").trim();
    const d = await jobs.dispatchJob(
      ctx,
      baseDispatch(repo, "glm", workOrder({ directive: { try_commands: ["git push origin main", "git commit -am sneaky", "curl -sS https://example.com", "ls"] } })),
    );
    await done(d.job_id);
    const view = (await views.getJobView(ctx, { job_id: d.job_id, include: ["qa_brief", "events_tail"] })) as Record<string, any>;
    expect(view.qa_brief.sandbox_denials).toBe(3);
    expect(view.events_tail.untrusted_worker_text).toMatch(/tool bash denied: git push origin main/);
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(git(repo, "remote").trim()).toBe("");
    expect(git(repo, "log", "--format=%s", d.branch)).not.toContain("sneaky");
  });
});
