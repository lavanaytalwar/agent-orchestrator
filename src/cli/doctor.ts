import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { loadConfig, allProfiles } from "../core/config.js";
import { getCtx, type Ctx } from "../core/context.js";
import { checkHealth } from "../core/health.js";
import { dispatchJob, finalizeJob } from "../core/jobs.js";
import { getJobView, waitJobs } from "../core/views.js";
import { runChecksTool } from "../core/checksrun.js";
import { gitVersion, versionAtLeast, git } from "../git/git.js";
import { resolveApiKey } from "../usage/ollama.js";
import { pkgRoot } from "../util/paths.js";
import { claudeSettingsPath, registeredMcp, skillLinkPath } from "./install.js";

export interface DoctorItem {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
}

function item(name: string, status: DoctorItem["status"], detail: string, fix?: string): DoctorItem {
  return fix ? { name, status, detail, fix } : { name, status, detail };
}

/** `orch doctor` (FR-OBS-3, AC-13): every check passes or names an actionable fix. */
export async function runDoctor(): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const node = process.versions.node;
  items.push(versionAtLeast(node, "22.13") ? item("node", "ok", `v${node} (${process.execPath})`) : item("node", "fail", `v${node}`, "Install Node 22.13 or later (node:sqlite)."));

  let ctx: Ctx;
  try {
    const loaded = loadConfig({ fresh: true });
    items.push(item("config", "ok", loaded.file ? `${loaded.file} is valid` : "no config file; built-in defaults in use"));
    for (const w of loaded.warnings) items.push(item("config", "warn", w, "Fix the routing references in ~/.orchestrator/config.yaml."));
    ctx = getCtx();
  } catch (err) {
    items.push(item("config", "fail", (err as Error).message, "Fix ~/.orchestrator/config.yaml (or $ORCH_CONFIG)."));
    return items;
  }
  const mode = ctx.db.get<{ journal_mode: string }>("PRAGMA journal_mode");
  items.push(item("state", mode?.journal_mode === "wal" ? "ok" : "warn", `${ctx.loaded.paths.db} (journal_mode=${mode?.journal_mode})`));

  const dist = ["mcp.js", "runner.js", "cli.js"].map((f) => path.join(pkgRoot(), "dist", f));
  const missing = dist.filter((f) => !fs.existsSync(f));
  items.push(missing.length ? item("build", "fail", `missing ${missing.join(", ")}`, "Run `pnpm build` in the Orchestrator repo.") : item("build", "ok", path.join(pkgRoot(), "dist")));

  const gv = await gitVersion();
  items.push(
    gv && versionAtLeast(gv, "2.38") ? item("git", "ok", `git ${gv}`) : item("git", "fail", `git ${gv ?? "not found"}`, "Install git 2.38 or later (worktrees, --trailer)."),
  );
  try {
    fs.mkdirSync(ctx.loaded.paths.worktrees, { recursive: true });
    const probe = path.join(ctx.loaded.paths.worktrees, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe);
    items.push(item("worktree root", "ok", `${ctx.loaded.paths.worktrees} is writable`));
  } catch (err) {
    items.push(item("worktree root", "fail", (err as Error).message, `Make ${ctx.loaded.paths.worktrees} writable or set home in config.yaml.`));
  }

  for (const p of allProfiles(ctx.loaded.config)) {
    if (!p.enabled) {
      items.push(item(`${p.id}`, "warn", "disabled in config"));
      continue;
    }
    const h = await checkHealth(ctx, p, {});
    for (const c of h.checks) items.push(item(`${p.id}: ${c.name}`, c.ok ? (c.warn ? "warn" : "ok") : "fail", c.detail, c.fix));
    if (h.binary) items.push(item(`${p.id}: binary path`, "ok", `${h.binary} — pin it with workers.${p.id}.binary if the Claude app's PATH differs`));
    for (const w of h.warnings) items.push(item(`${p.id}`, "warn", w));
    const plan = h.facts?.plan_type;
    if (plan) items.push(item(`${p.id}: plan`, plan === "free" ? "warn" : "ok", `ChatGPT plan_type ${plan}`, plan === "free" ? "Paid-only models are refused on a free plan; change the model or plan." : undefined));
  }

  for (const [id, pool] of Object.entries(ctx.loaded.config.pools)) {
    const key = await resolveApiKey(pool.api_key);
    items.push(
      key
        ? item(`${id}: api key`, "ok", "configured (balance and usage endpoints enabled)")
        : item(`${id}: api key`, "warn", "not configured (optional; enables balance/usage in list_workers)", "Store it: security add-generic-password -s orchestrator-ollama -a $USER -w <key>, or export OLLAMA_API_KEY."),
    );
  }

  const mcp = registeredMcp();
  const mcpPath = path.join(pkgRoot(), "dist", "mcp.js");
  if (!mcp) {
    items.push(item("claude code: mcp", "fail", "orchestrator is not registered in ~/.claude.json (user scope)", "Run `orch install --mcp` (uses `claude mcp add-json --scope user`)."));
  } else {
    const args = (mcp.args as string[] | undefined) ?? [];
    const ok = args.some((a) => a === mcpPath || (a.endsWith("dist/mcp.js") && fs.existsSync(a)));
    items.push(ok ? item("claude code: mcp", "ok", `registered: ${String(mcp.command)} ${args.join(" ")}`) : item("claude code: mcp", "warn", `registered with args ${args.join(" ")}, which do not point at ${mcpPath}`, "Re-run `orch install --mcp`."));
  }
  const skill = path.join(skillLinkPath(), "SKILL.md");
  items.push(fs.existsSync(skill) ? item("claude code: skill", "ok", skillLinkPath()) : item("claude code: skill", "warn", "orchestrate skill not installed", "Run `orch install --skill`."));
  let dirsOk = false;
  try {
    const s = JSON.parse(fs.readFileSync(claudeSettingsPath(), "utf8")) as { permissions?: { additionalDirectories?: string[] } };
    dirsOk = (s.permissions?.additionalDirectories ?? []).some((d) => path.resolve(d.replace(/^~/, os.homedir())) === ctx.loaded.paths.worktrees);
  } catch {
    dirsOk = false;
  }
  items.push(
    dirsOk
      ? item("claude code: worktree access", "ok", `${ctx.loaded.paths.worktrees} in permissions.additionalDirectories`)
      : item("claude code: worktree access", "warn", "job worktrees are not in permissions.additionalDirectories", "Run `orch install --settings` so Claude can read and fix job worktrees."),
  );
  return items;
}

const SMOKE_WO = `# Work order: Fix add() so the smoke test passes

## Objective
\`node test.js\` prints PASS and exits 0.

## Context
- Stack: Node.js (CommonJS), no dependencies.
- Relevant files:
  - \`add.js\`: exports \`add(a, b)\`, which currently subtracts.
  - \`test.js\`: asserts that \`add(2, 3) === 5\`.

## Scope
- Allowed to change: \`add.js\`
- Must not change: \`test.js\`

## Plan
1. In \`add.js\`, make \`add(a, b)\` return \`a + b\`.
2. Run \`node test.js\` and confirm it prints PASS.

## Interfaces & contracts
- \`add(a: number, b: number): number\` stays a CommonJS export named \`add\`.

## Constraints
- No new dependencies. No network access needed. Do not edit \`test.js\`.

## Acceptance criteria
- AC1: \`node test.js\` prints PASS and exits 0.
  Verify: \`node test.js\`

## Verification commands
\`\`\`bash
node test.js
\`\`\`

## Stop conditions
- If \`test.js\` cannot pass by changing \`add.js\` alone, report status "blocked".
`;

export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return a === "y" || a === "yes";
  } finally {
    rl.close();
  }
}

/** `orch doctor --contract`: one tiny real job per enabled profile (uses quota; AC-2). */
export async function runContractSmoke(log: (s: string) => void): Promise<{ worker: string; ok: boolean; detail: string }[]> {
  const ctx = getCtx();
  const repo = fs.mkdtempSync(path.join(ctx.loaded.paths.tmp, "smoke-repo-"));
  fs.writeFileSync(path.join(repo, "add.js"), "function add(a, b) { return a - b; }\nmodule.exports = { add };\n");
  fs.writeFileSync(path.join(repo, "test.js"), "const { add } = require('./add');\nif (add(2, 3) !== 5) { console.error('FAIL'); process.exit(1); }\nconsole.log('PASS');\n");
  await git(["init", "--quiet"], { cwd: repo });
  await git(["add", "-A"], { cwd: repo });
  await git(["commit", "--quiet", "-m", "smoke fixture"], {
    cwd: repo,
    env: { GIT_AUTHOR_NAME: "Orchestrator", GIT_AUTHOR_EMAIL: "orchestrator@localhost", GIT_COMMITTER_NAME: "Orchestrator", GIT_COMMITTER_EMAIL: "orchestrator@localhost" },
  });
  const results: { worker: string; ok: boolean; detail: string }[] = [];
  const jobs: { worker: string; id: string }[] = [];
  for (const p of allProfiles(ctx.loaded.config).filter((x) => x.enabled)) {
    try {
      const d = await dispatchJob(ctx, {
        worker: p.id, repo_path: repo, title: `Smoke test on ${p.id}`, category: "bugfix", tier: "S", work_order: SMOKE_WO,
        expectations: [
          { id: "E1", type: "behavior", statement: "node test.js prints PASS", verify: "check:wo-1", shared: true },
          { id: "E2", type: "footprint", statement: "≈1 files, ≈1 added lines", verify: "diff", shared: false },
        ],
        routing_rationale: "orch doctor --contract smoke test", timeout_min: 15,
      });
      jobs.push({ worker: p.id, id: d.job_id });
      log(`dispatched ${d.job_id} to ${p.id}`);
    } catch (err) {
      results.push({ worker: p.id, ok: false, detail: `dispatch failed: ${(err as Error).message}` });
    }
  }
  if (jobs.length) {
    await waitJobs(ctx, { job_ids: jobs.map((j) => j.id), mode: "all", timeout_s: 1200 }, { onProgress: (s, m) => log(`${s}s ${m}`) });
  }
  for (const j of jobs) {
    const view = (await getJobView(ctx, { job_id: j.id, include: ["report", "qa_brief"] })) as { job: { status: string }; error?: { class: string; what_happened: string } };
    let ok = view.job.status === "needs_review";
    let detail = `status ${view.job.status}${view.error ? ` (${view.error.class}: ${view.error.what_happened})` : ""}`;
    if (ok) {
      const checks = (await runChecksTool(ctx, { job_id: j.id, baseline_on_failure: false })) as { all_passed: boolean };
      const reportValid = (await getJobView(ctx, { job_id: j.id, include: [] })) as { rounds: { report_valid: boolean | null }[] };
      const valid = reportValid.rounds.some((r) => r.report_valid);
      ok = checks.all_passed && valid;
      detail = `report ${valid ? "valid" : "INVALID"}, independent check ${checks.all_passed ? "passed" : "FAILED"}`;
    }
    results.push({ worker: j.worker, ok, detail: `${j.id}: ${detail}` });
    try {
      await finalizeJob(ctx, { job_id: j.id, action: "discard" });
    } catch {
      /* best effort */
    }
  }
  fs.rmSync(repo, { recursive: true, force: true });
  return results;
}
