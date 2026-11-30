import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { redact, redactDeep, findSecrets } from "../../src/security/redact.js";
import { buildEnv, isDeniedEnv, gitEnv } from "../../src/security/env.js";
import { parseUnifiedDiff } from "../../src/qa/unidiff.js";
import { detectRedFlags } from "../../src/qa/redflags.js";
import { diffPackageSets, parseLockfile, isLockfile } from "../../src/qa/lockfiles.js";
import { applyChecksToBrief, canonicalCommand, commandsMatch, footprintVerdict, parseFootprint, type QaBrief } from "../../src/qa/brief.js";
import { compileScope } from "../../src/git/scope.js";
import { parseNameStatusZ, parseNumstatZ } from "../../src/git/diff.js";
import { parseApplyConflicts } from "../../src/git/finalize.js";
import { createSnapshot } from "../../src/git/snapshot.js";
import { checkpoint, dirtyPaths, resetToHead } from "../../src/git/checkpoint.js";
import { ADD_REPO, git, makeRepo, tmpDir } from "../helpers/env.js";

describe("redaction (§15, NFR-SEC-4)", () => {
  it("redacts every listed secret format and keeps JSON lines valid", () => {
    const secrets = {
      openai: "sk-proj-abcdefghijklmnopqrstuvwxyz0123",
      anthropic: "sk-ant-api03-abcdefghijklmnop",
      github: `ghp_${"a".repeat(36)}`,
      aws: "AKIAABCDEFGHIJKLMNOP",
      slack: "xoxb-1234567890-abcdef",
      bearer: "Bearer abcdefghijklmnopqrstuvwxyz.12345",
    };
    for (const [k, v] of Object.entries(secrets)) {
      expect(redact(`token=${v} end`), k).not.toContain(v);
      expect(findSecrets(v).length, k).toBeGreaterThan(0);
    }
    const line = JSON.stringify({ text: `key ${secrets.openai} and -----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY----- done` });
    const red = redact(line);
    expect(() => JSON.parse(red)).not.toThrow();
    expect(red).toContain("[REDACTED:openai_key]");
    expect(red).toContain("[REDACTED:private_key]");
    expect(redactDeep({ a: [secrets.github], b: { c: secrets.aws } })).toEqual({ a: ["[REDACTED:github_token]"], b: { c: "[REDACTED:aws_access_key]" } });
    expect(redact("plain text")).toBe("plain text");
  });
});

describe("worker environment allowlist (§10.2, FR-EXE-7, NFR-SEC-1)", () => {
  it("drops everything except the allowlist, never passes credentials, defangs git", () => {
    const source = {
      PATH: "/bin", HOME: "/h", USER: "u", LANG: "en_US.UTF-8", LC_ALL: "C", TMPDIR: "/t", TZ: "UTC", SHELL: "/bin/zsh",
      ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", GH_TOKEN: "x", GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", NPM_TOKEN: "x", SSH_AUTH_SOCK: "/s",
      RANDOM_VAR: "x", DATABASE_URL_TEST: "postgres://test",
    };
    const { env, refused } = buildEnv({ source, passthrough: ["DATABASE_URL_TEST", "GH_TOKEN", "AWS_PROFILE"] });
    expect(Object.keys(env).sort()).toEqual(
      ["DATABASE_URL_TEST", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "LC_ALL", "NO_COLOR", "PATH", "SHELL", "TERM", "TMPDIR", "TZ", "USER"].sort(),
    );
    expect(refused).toEqual(["GH_TOKEN", "AWS_PROFILE"]);
    expect(env).toMatchObject({ TERM: "dumb", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "false", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" });
    expect(isDeniedEnv("AWS_REGION")).toBe(true);
    expect(gitEnv().GIT_OPTIONAL_LOCKS).toBe("0");
  });
});

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,5 @@
 const x = 1;
+console.log(x); // TODO remove
+// eslint-disable-next-line
 export {};
diff --git a/src/a.test.ts b/src/a.test.ts
--- a/src/a.test.ts
+++ b/src/a.test.ts
@@ -1,4 +1,3 @@
-it('a', () => {});
-it('b', () => {});
+it.skip('a', () => {});
 done();
diff --git a/old.test.js b/old.test.js
deleted file mode 100644
--- a/old.test.js
+++ /dev/null
@@ -1 +0,0 @@
-test('x', () => {});
diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml
new file mode 100644
--- /dev/null
+++ b/.github/workflows/ci.yml
@@ -0,0 +1 @@
+on: push
diff --git a/img.png b/img.png
new file mode 100644
Binary files /dev/null and b/img.png differ
diff --git a/tool.py b/tool.py
--- a/tool.py
+++ b/tool.py
@@ -1 +1,2 @@
 x = 1
+print(x)
diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -1 +1,2 @@
 lockfileVersion: '9.0'
+# changed
`;

describe("diff parsing and red flags (§9.1)", () => {
  it("parses files with new-file line numbers", () => {
    const files = parseUnifiedDiff(DIFF);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts", "src/a.test.ts", "old.test.js", ".github/workflows/ci.yml", "img.png", "tool.py", "pnpm-lock.yaml"]);
    expect(files[0]!.added).toEqual([{ line: 2, text: "console.log(x); // TODO remove" }, { line: 3, text: "// eslint-disable-next-line" }]);
    expect(files[2]).toMatchObject({ isDeleted: true });
    expect(files[4]).toMatchObject({ binary: true, isNew: true });
  });
  it("detects each red-flag type with path and line", () => {
    const { flags, counts } = detectRedFlags(parseUnifiedDiff(DIFF), { sizes: new Map([["tool.py", 600 * 1024]]) });
    const has = (type: string, p: string, line?: number) =>
      flags.some((f) => f.type === type && f.path === p && (line === undefined || f.line === line));
    expect(has("debug_leftover", "src/a.ts", 2)).toBe(true);
    expect(has("todo_added", "src/a.ts", 2)).toBe(true);
    expect(has("suppression_added", "src/a.ts", 3)).toBe(true);
    expect(has("test_skipped", "src/a.test.ts", 1)).toBe(true);
    expect(has("test_deleted", "src/a.test.ts")).toBe(true); // net fewer test cases
    expect(has("test_deleted", "old.test.js")).toBe(true);
    expect(has("ci_changed", ".github/workflows/ci.yml")).toBe(true);
    expect(has("large_or_binary", "img.png")).toBe(true);
    expect(has("large_or_binary", "tool.py")).toBe(true);
    expect(has("debug_leftover", "tool.py", 2)).toBe(true);
    expect(has("deps_changed", "pnpm-lock.yaml")).toBe(true);
    expect(counts.debug_leftover).toBe(2);
  });
});

describe("dependency diff (FR-QA-10)", () => {
  it("npm, pnpm, yarn (v1 and berry), Cargo, Go, Poetry, uv and requirements", () => {
    const npm = (deps: Record<string, string>) => JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries([["", {}], ...Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v }])]) });
    expect(diffPackageSets("package-lock.json", parseLockfile("package-lock.json", npm({ a: "1.0.0", b: "2.0.0" })), parseLockfile("package-lock.json", npm({ a: "1.1.0", c: "3.0.0" })))).toMatchObject({
      added: ["c@3.0.0"], changed: ["a 1.0.0 → 1.1.0"], removed: ["b@2.0.0"],
    });
    const pnpm9 = "lockfileVersion: '9.0'\npackages:\n  zod@3.24.1:\n    resolution: {integrity: x}\n  '@scope/pkg@1.0.0':\n    resolution: {integrity: y}\n";
    expect([...parseLockfile("pnpm-lock.yaml", pnpm9)!.keys()].sort()).toEqual(["@scope/pkg", "zod"]);
    const pnpm6 = "lockfileVersion: '6.0'\npackages:\n  /express@4.19.2:\n    resolution: {integrity: x}\n  /react@18.2.0(react-dom@18.2.0):\n    resolution: {integrity: y}\n";
    expect(parseLockfile("pnpm-lock.yaml", pnpm6)!.get("react")).toEqual(new Set(["18.2.0"]));
    const yarn1 = '"lodash@^4.17.0", lodash@^4.17.21:\n  version "4.17.21"\n  resolved "x"\n\n"@babel/core@^7":\n  version "7.24.0"\n';
    expect(parseLockfile("yarn.lock", yarn1)!.get("@babel/core")).toEqual(new Set(["7.24.0"]));
    const berry = '__metadata:\n  version: 8\n\n"left-pad@npm:^1.3.0":\n  version: 1.3.0\n';
    expect(parseLockfile("yarn.lock", berry)!.get("left-pad")).toEqual(new Set(["1.3.0"]));
    const toml = '[[package]]\nname = "serde"\nversion = "1.0.200"\n\n[[package]]\nname = "tokio"\nversion = "1.37.0"\n[package.dependencies]\nx = "1"\n';
    for (const f of ["Cargo.lock", "poetry.lock", "uv.lock"]) expect([...parseLockfile(f, toml)!.keys()].sort()).toEqual(["serde", "tokio"]);
    const gosum = "github.com/pkg/errors v0.9.1 h1:abc=\ngithub.com/pkg/errors v0.9.1/go.mod h1:def=\n";
    expect(parseLockfile("go.sum", gosum)!.get("github.com/pkg/errors")).toEqual(new Set(["v0.9.1"]));
    expect(parseLockfile("requirements.txt", "requests==2.31.0\n# c\nflask>=3.0\n")!.get("requests")).toEqual(new Set(["2.31.0"]));
    expect(diffPackageSets("weird.lock", null, null)).toMatchObject({ parsed: false, note: "changed, not parsed" });
    expect(isLockfile("frontend/pnpm-lock.yaml")).toBe(true);
    expect(isLockfile("src/index.ts")).toBe(false);
  });
});

describe("brief helpers", () => {
  it("footprint parsing and verdicts", () => {
    expect(parseFootprint("≈4 files, ≈150 added lines")).toEqual({ files: 4, added: 150 });
    expect(footprintVerdict({ files: 4, added: 150 }, { files: 4, added: 182 })).toEqual({ files: "4 vs ≈4", added: "182 vs ≈150", verdict: "ok" });
    expect(footprintVerdict({ files: 2, added: 30 }, { files: 9, added: 30 })!.verdict).toBe("over");
    expect(footprintVerdict({ files: 4, added: 400 }, { files: 4, added: 20 })!.verdict).toBe("under");
    expect(footprintVerdict({}, { files: 1, added: 1 })).toBeNull();
  });
  it("claims match independent checks across shell wrappers", () => {
    expect(canonicalCommand("/bin/zsh -lc 'pnpm vitest run'")).toBe("pnpm vitest run");
    expect(commandsMatch("cd /wt && pnpm test", "pnpm test")).toBe(true);
    expect(commandsMatch("pnpm test", "pnpm lint")).toBe(false);
    const brief = { report_mismatches: [], checks_last: null } as unknown as QaBrief;
    const report = {
      status: "completed", summary: "", steps: [], files_changed: [], deviations: [], assumptions: [], open_questions: [],
      commands_run: [{ command: "bash -lc \"pnpm test\"", exit_code: 0, result: "ok" }], acceptance: [{ id: "AC2", met: true, evidence: "" }],
    } as never;
    const out = applyChecksToBrief(brief, 1, [
      { name: "test", cmd: "pnpm test", status: "fail", baseline: "regression" },
      { name: "wo-2", cmd: "pnpm lint", status: "timeout", baseline: null },
      { name: "wo-3", cmd: "node x.js", status: "pass", baseline: null },
    ], report, [{ id: "AC2", verify: "pnpm lint" }]);
    expect(out.report_mismatches.map((m) => m.check)).toEqual(["test", "wo-2"]);
    expect(out.checks_last).toMatchObject({ round: 1, all_passed: false });
  });
  it("reproduce → fix → verify is not an inconsistent status (real Codex report from the smoke run)", async () => {
    const { statusMismatches, lastRuns } = await import("../../src/qa/brief.js");
    const base = {
      status: "completed", summary: "", files_changed: [], deviations: [], assumptions: [], open_questions: [],
      steps: [{ step: 1, status: "done", notes: "" }], acceptance: [{ id: "AC1", met: true, evidence: "PASS" }],
    };
    const smoke = {
      ...base,
      commands_run: [
        { command: "node test.js", exit_code: 1, result: "Before the fix, printed `FAIL`." },
        { command: "node test.js", exit_code: 0, result: "After the fix, printed `PASS`." },
      ],
    } as never;
    expect(statusMismatches(smoke)).toEqual([]);
    expect(lastRuns(smoke)).toEqual([{ command: "node test.js", exit_code: 0, result: "After the fix, printed `PASS`." }]);
    const brokeAgain = { ...base, commands_run: [{ command: "node test.js", exit_code: 0, result: "" }, { command: "/bin/zsh -lc 'node test.js'", exit_code: 1, result: "" }] } as never;
    expect(statusMismatches(brokeAgain)[0]!.detail).toMatch(/final run of reported command\(s\) exited non-zero/);
    expect(statusMismatches({ ...base, status: "partial", commands_run: [{ command: "x", exit_code: 1, result: "" }] } as never)).toEqual([]);
  });

  it("scope: allow + new files minus deny and protected paths", () => {
    const s = compileScope({ allow: ["src/middleware/**", "src/config/index.ts", "docs"], deny: ["src/middleware/legacy.ts"], new_files: ["tests/x.test.ts"] }, [".github/**"]);
    expect(s.check("src/middleware/rate.ts")).toEqual({ in_scope: true });
    expect(s.check("src/config/index.ts")).toEqual({ in_scope: true });
    expect(s.check("docs/readme.md")).toEqual({ in_scope: true });
    expect(s.check("tests/x.test.ts")).toEqual({ in_scope: true });
    expect(s.check("src/middleware/legacy.ts")).toEqual({ in_scope: false, reason: "denied" });
    expect(s.check(".github/workflows/ci.yml")).toEqual({ in_scope: false, reason: "protected" });
    expect(s.check("src/routes/a.ts")).toEqual({ in_scope: false, reason: "not_allowed" });
  });
});

describe("git helpers", () => {
  it("parses -z name-status/numstat (renames, binaries) and apply conflicts", () => {
    expect(parseNameStatusZ("M\0a.ts\0R100\0old.ts\0new.ts\0A\0b.png\0")).toEqual([
      { status: "M", path: "a.ts" }, { status: "R", path: "new.ts", old_path: "old.ts" }, { status: "A", path: "b.png" },
    ]);
    const n = parseNumstatZ("3\t1\ta.ts\0" + "0\t0\t\0old.ts\0new.ts\0" + "-\t-\tb.png\0");
    expect(n.get("a.ts")).toEqual({ added: 3, deleted: 1, binary: false });
    expect(n.get("new.ts")).toEqual({ added: 0, deleted: 0, binary: false });
    expect(n.get("b.png")).toEqual({ added: 0, deleted: 0, binary: true });
    expect(parseApplyConflicts("error: patch failed: src/a.ts:12\nerror: src/a.ts: patch does not apply\nerror: new.ts: already exists in working directory\n")).toEqual(["src/a.ts", "new.ts"]);
  });

  it("snapshot: clean tree → HEAD; dirty tree → synthetic commit, user's index and files untouched", async () => {
    const repo = makeRepo(ADD_REPO);
    const tmp = path.join(repo, "..", path.basename(repo) + "-tmp");
    const head = git(repo, "rev-parse", "HEAD").trim();
    expect((await createSnapshot(repo, tmp, "t")).baseCommit).toBe(head);
    fs.writeFileSync(path.join(repo, "add.js"), "changed\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "untracked\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), "secret.env\n");
    fs.writeFileSync(path.join(repo, "secret.env"), "TOKEN=1\n");
    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));
    const statusBefore = git(repo, "status", "--porcelain");
    const snap = await createSnapshot(repo, tmp, "t");
    expect(snap.dirty).toBe(true);
    expect(snap.sourceHead).toBe(head);
    expect(git(repo, "rev-parse", `${snap.baseCommit}^`).trim()).toBe(head);
    expect(git(repo, "show", `${snap.baseCommit}:new.txt`)).toBe("untracked\n");
    expect(git(repo, "show", `${snap.baseCommit}:add.js`)).toBe("changed\n");
    expect(() => git(repo, "show", `${snap.baseCommit}:secret.env`)).toThrow(); // ignored files stay out
    expect(fs.readFileSync(path.join(repo, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
  });

  it("worktrees: create, refuse to force a locked one, prune a missing one; repo queries", async () => {
    const { addJobWorktree, addDetachedWorktree, removeWorktree, deleteBranch } = await import("../../src/git/worktree.js");
    const g = await import("../../src/git/git.js");
    const repo = makeRepo(ADD_REPO);
    const head = git(repo, "rev-parse", "HEAD").trim();
    const wt = path.join(path.dirname(repo), `${path.basename(repo)}-wt`);
    await addJobWorktree(repo, wt, "orch/j-test", head);
    expect(await g.branchExists(repo, "orch/j-test")).toBe(true);
    expect(await g.repoRootOf(wt)).toBe(fs.realpathSync(wt));
    git(repo, "worktree", "lock", wt);
    expect(await removeWorktree(repo, wt)).toMatchObject({ removed: false, locked: true });
    git(repo, "worktree", "unlock", wt);
    expect(await removeWorktree(repo, wt)).toEqual({ removed: true });
    expect(await removeWorktree(repo, wt)).toEqual({ removed: true }); // already gone → prune
    expect(await deleteBranch(repo, "orch/j-test")).toBe(true);
    const det = `${wt}-detached`;
    await addDetachedWorktree(repo, det, head);
    expect(fs.existsSync(path.join(det, "add.js"))).toBe(true);
    await removeWorktree(repo, det);
    expect(await g.hasCommits(repo)).toBe(true);
    expect(await g.revParse(repo, "nope")).toBeNull();
    expect(await g.showFile(repo, head, "README.md")).toBe("# demo\n");
    expect(await g.showFile(repo, head, "missing")).toBeNull();
    expect(await g.blobSize(repo, head, "README.md")).toBe(7);
    expect((await g.lsTree(repo, head)).sort()).toEqual(["README.md", "add.js", "test.js"]);
    expect(g.versionAtLeast((await g.gitVersion())!, "2.38")).toBe(true);
    expect(g.versionAtLeast("2.37.9", "2.38")).toBe(false);
    expect(await g.repoRootOf(path.dirname(repo))).toBeNull();
    await expect(g.git(["rev-parse", "--verify", "nope^{commit}"], { cwd: repo })).rejects.toMatchObject({ name: "GitError" });
  });

  it("gc removes finalized worktrees, branches and artifacts older than the cutoff but keeps rows", async () => {
    const { Db } = await import("../../src/state/db.js");
    const { gcFinalized } = await import("../../src/git/gc.js");
    const { addJobWorktree } = await import("../../src/git/worktree.js");
    const home = tmpDir("gc-home");
    const db = new Db(path.join(home, "state.db"));
    const repo = makeRepo(ADD_REPO);
    const wt = path.join(home, "worktrees", "j-gc");
    await addJobWorktree(repo, wt, "orch/j-261126-gcgc", git(repo, "rev-parse", "HEAD").trim());
    fs.mkdirSync(path.join(home, "jobs", "j-261126-gcgc"), { recursive: true });
    const old = "2000-01-01T00:00:00Z";
    db.run(
      `INSERT INTO jobs (id, repo_root, title, category, tier, mode, worker, model, status, base_ref, base_commit, branch, worktree, scope_json, checks_json,
        expectations_json, timeout_min, routing_rationale, created_at, updated_at, finalized_at)
       VALUES ('j-261126-gcgc', ?, 't', 'feature', 'S', 'implement', 'glm', 'm', 'finalized', 'HEAD', 'x', 'orch/j-261126-gcgc', ?, '{}', '[]', '[]', 45, 'r', ?, ?, ?)`,
      [repo, wt, old, old, old],
    );
    db.run("INSERT INTO events (job_id, n, seq, ts, kind, summary) VALUES ('j-261126-gcgc', 1, 1, ?, 'message', 'x')", [old]);
    expect((await gcFinalized(db, home, 86400e3, true))[0]).toMatchObject({ job_id: "j-261126-gcgc", worktree_removed: true, artifacts_removed: true });
    expect(fs.existsSync(wt)).toBe(true); // dry run changed nothing
    const res = await gcFinalized(db, home, 86400e3, false);
    expect(res[0]).toMatchObject({ worktree_removed: true, branch_deleted: true, artifacts_removed: true });
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", "orch/j-261126-gcgc").trim()).toBe("");
    expect(db.get<{ c: number }>("SELECT COUNT(*) AS c FROM events")!.c).toBe(0);
    expect(db.get<{ gc_at: string }>("SELECT gc_at FROM jobs")!.gc_at).toBeTruthy();
    expect(await gcFinalized(db, home, 86400e3, false)).toEqual([]); // idempotent
  });

  it("checkpoint commits with trailers; resetToHead reverts check side effects", async () => {
    const repo = makeRepo(ADD_REPO);
    fs.writeFileSync(path.join(repo, "x.txt"), "x\n");
    const cp = await checkpoint(repo, { jobId: "j-1", n: 1, actor: "glm" });
    expect(cp.changed).toBe(true);
    const msg = git(repo, "log", "-1", "--format=%an%n%B");
    expect(msg).toContain("orch-glm");
    expect(msg).toContain("Orch-Job: j-1");
    expect(msg).toContain("Orch-Round: 1");
    expect(msg).toContain("Orch-Actor: glm");
    expect((await checkpoint(repo, { jobId: "j-1", n: 2, actor: "glm" })).changed).toBe(false);
    fs.writeFileSync(path.join(repo, "add.js"), "mutated by a check\n");
    fs.writeFileSync(path.join(repo, "artifact.out"), "build output\n");
    expect((await dirtyPaths(repo)).sort()).toEqual(["add.js", "artifact.out"]);
    expect((await resetToHead(repo)).sort()).toEqual(["add.js", "artifact.out"]);
    expect(await dirtyPaths(repo)).toEqual([]);
  });
});
