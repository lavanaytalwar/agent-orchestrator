import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.js";
import type { Category, CheckSpec, Expectation, JobOptions, JobRow, Mode, Privacy, RoundRow, Tier, Verdict } from "./types.js";
import { RETRYABLE_CLASSES } from "./types.js";
import { effortFor, loadProjectConfig, workerProfile, type WorkerProfile } from "./config.js";
import { OrchError } from "./errors.js";
import { newJobId } from "./ids.js";
import { availability } from "./routing.js";
import { cachedHealth, checkHealth } from "./health.js";
import { tick } from "./scheduler.js";
import {
  getJob, getRounds, headCheckpoint, jobChecks, jobExpectations, jobOptions, latestRound, latestWorkerRound, previousCheckpoint, requireJob, roundOptions, touchJob,
} from "./store.js";
import { branchExists, gitRaw, hasCommits, lsTree, repoRootOf, revParse, showFile } from "../git/git.js";
import { createSnapshot } from "../git/snapshot.js";
import { checkpoint, dirtyPaths } from "../git/checkpoint.js";
import { diffPatch, diffStat } from "../git/diff.js";
import { addDetachedWorktree, deleteBranch, removeWorktree } from "../git/worktree.js";
import { applyPatch, computeDrift, type Drift } from "../git/finalize.js";
import { runSetup } from "../git/setup.js";
import { parseWorkOrder, forbidsNewDependencies } from "../workorder/parse.js";
import { lintWorkOrder } from "../workorder/lint.js";
import { assemblePrompt } from "../workorder/assemble.js";
import { REPORT_JSON_SCHEMA } from "../workorder/report.js";
import { runCheck, type CheckResult } from "../qa/checks.js";
import { budgetStatus } from "../usage/budget.js";
import { isLockfile, isManifest } from "../qa/lockfiles.js";
import { workerBaseEnv } from "./health.js";
import { ensureDir, exists, writeJson, readText } from "../util/fsx.js";
import { jobDir, roundDir, worktreePath } from "../util/paths.js";
import { normalizeCommand, nowIso } from "../util/text.js";
import { G4_CHECKLIST } from "./protocol.js";

// ---------------------------------------------------------------------------
// Per-job mutex so concurrent tool calls never commit QA fixes twice.
// ---------------------------------------------------------------------------
const locks = new Map<string, Promise<unknown>>();
export async function withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(jobId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => mine);
  locks.set(jobId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(jobId) === chained) locks.delete(jobId);
  }
}

// ---------------------------------------------------------------------------
// dispatch_job
// ---------------------------------------------------------------------------

export interface DispatchInput {
  worker: string;
  repo_path: string;
  title: string;
  category: Category;
  tier: Tier;
  mode?: Mode;
  work_order: string;
  expectations: Expectation[];
  routing_rationale: string;
  checks?: CheckSpec[];
  network?: boolean;
  privacy?: Privacy;
  base_ref?: string;
  review_of?: string;
  model?: string;
  effort?: string;
  timeout_min?: number;
  images?: string[];
  context_files?: string[];
  priority?: number;
  idempotency_key?: string;
  init_git?: boolean;
  override_budget?: boolean;
  force?: boolean;
  parent_job_id?: string;
}

export interface DispatchResult {
  job_id: string;
  status: string;
  worktree: string;
  branch: string;
  base_commit: string;
  lint: { errors: unknown[]; warnings: unknown[] };
  queue_position: number;
  worker: string;
  model: string;
  effort: string | null;
  checks: string[];
  warnings: string[];
  idempotent_replay?: boolean;
}

/** Work-order checks: dispatch override, else project checks + "Verification commands" (wo-N), de-duplicated (§9.3). */
export function resolveChecks(override: CheckSpec[] | undefined, project: CheckSpec[], woCommands: string[]): CheckSpec[] {
  if (override?.length) {
    const seen = new Set<string>();
    return override.filter((c) => !seen.has(c.name) && seen.add(c.name));
  }
  const out: CheckSpec[] = [...project];
  const seen = new Set(out.map((c) => normalizeCommand(c.cmd)));
  woCommands.forEach((cmd, i) => {
    const k = normalizeCommand(cmd);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ name: `wo-${i + 1}`, cmd });
  });
  return out;
}

async function initGitRepo(dir: string): Promise<string> {
  await gitRaw(["init", "--quiet"], { cwd: dir });
  const first = await gitRaw(["commit", "--allow-empty", "--quiet", "-m", "Initial commit"], { cwd: dir, allowFail: true });
  if (first.code !== 0) {
    await gitRaw(["commit", "--allow-empty", "--quiet", "-m", "Initial commit"], {
      cwd: dir,
      env: { GIT_AUTHOR_NAME: "Orchestrator", GIT_AUTHOR_EMAIL: "orchestrator@localhost", GIT_COMMITTER_NAME: "Orchestrator", GIT_COMMITTER_EMAIL: "orchestrator@localhost" },
    });
  }
  return (await repoRootOf(dir)) ?? dir;
}

function queuePosition(ctx: Ctx, job: JobRow): number {
  if (job.status !== "queued") return 0;
  const row = ctx.db.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM jobs WHERE status = 'queued' AND (priority > ? OR (priority = ? AND created_at < ?))",
    [job.priority, job.priority, job.created_at],
  );
  return (row?.c ?? 0) + 1;
}

export async function dispatchJob(ctx: Ctx, input: DispatchInput): Promise<DispatchResult> {
  const { db, loaded } = ctx;
  const { config, home } = loaded;

  if (input.idempotency_key) {
    const ex = db.get<JobRow>("SELECT * FROM jobs WHERE idempotency_key = ?", [input.idempotency_key]);
    if (ex) {
      const o = jobOptions(ex);
      return {
        job_id: ex.id, status: ex.status, worktree: ex.worktree, branch: ex.branch, base_commit: ex.base_commit,
        lint: o.lint ?? { errors: [], warnings: [] }, queue_position: queuePosition(ctx, ex), worker: ex.worker, model: ex.model,
        effort: ex.effort, checks: jobChecks(ex).map((c) => c.name), warnings: ["idempotency_key matched an existing job; nothing new was created"],
        idempotent_replay: true,
      };
    }
  }

  if (input.routing_rationale.length > 500) {
    throw new OrchError("invalid_input", `routing_rationale is ${input.routing_rationale.length} characters; the limit is 500.`, "The rationale is too long.", "Shorten routing_rationale to ≤ 500 characters (FR-ORC-4).");
  }
  if (input.title.length > 80) {
    throw new OrchError("invalid_input", `title is ${input.title.length} characters; the limit is 80.`, "The title is too long.", "Use an imperative title of at most 80 characters.");
  }
  const profile = workerProfile(config, input.worker);
  if (!profile) {
    throw new OrchError("unknown_worker", `Unknown worker "${input.worker}".`, "The profile is not configured.", `Use one of: ${Object.keys(config.workers).join(", ")}.`);
  }
  if (!path.isAbsolute(input.repo_path)) {
    throw new OrchError("invalid_input", `repo_path must be absolute (got "${input.repo_path}").`, "A relative path is ambiguous for a long-lived server.", "Pass the absolute path of the repository.");
  }
  if (!exists(input.repo_path)) {
    throw new OrchError("invalid_input", `repo_path ${input.repo_path} does not exist.`, "Wrong path.", "Pass the absolute path of an existing repository.");
  }
  const mode: Mode = input.mode ?? "implement";
  const privacy: Privacy = input.privacy ?? "normal";

  // Privacy is a hard filter that never relaxes (FR-RTE-7): refuse before touching anything.
  if (privacy === "local_only" && profile.location !== "local") {
    const local = Object.entries(config.workers).filter(([, w]) => w.location === "local" && w.enabled).map(([id]) => id);
    throw new OrchError(
      "privacy_refused",
      `Refused: the job is local_only, but worker "${profile.id}" runs in the cloud. Nothing was sent anywhere.`,
      local.length ? `Only these local workers may take local_only jobs: ${local.join(", ")}.` : "None of the configured workers runs on this machine (all v1 profiles are cloud models).",
      local.length ? `Dispatch to ${local[0]}.` : "Tell the user that local_only work cannot be delegated with the current workers; ask how to proceed.",
      { privacy, worker: profile.id },
    );
  }

  let repoRoot = await repoRootOf(input.repo_path);
  if (!repoRoot) {
    if (!input.init_git) {
      throw new OrchError(
        "not_a_repo",
        `${input.repo_path} is not inside a git repository.`,
        "Jobs run in isolated git worktrees, which need a repository.",
        "Ask the user whether to run `git init` here. If they agree, dispatch again with init_git: true (an empty first commit is created).",
      );
    }
    repoRoot = await initGitRepo(input.repo_path);
  }
  if (!(await hasCommits(repoRoot))) {
    if (!input.init_git) {
      throw new OrchError("no_commits", `${repoRoot} has no commits yet.`, "Worktrees need a commit to start from.", "Ask the user to make a first commit, or dispatch with init_git: true after they agree.");
    }
    await initGitRepo(repoRoot);
  }
  const { project } = loadProjectConfig(repoRoot);
  const images = (input.images ?? []).map((p) => path.resolve(repoRoot!, p));
  for (const img of images) {
    if (!exists(img)) throw new OrchError("invalid_input", `Image not found: ${img}.`, "Wrong image path.", "Pass absolute paths of existing image files.");
  }

  const health = cachedHealth(ctx, profile.id, 60 * 60_000) ?? (await checkHealth(ctx, profile, { quick: true }));
  const av = availability(db, config, profile, { project, needsVision: images.length > 0, privacy, health, overrideBudget: input.override_budget });
  if (!av.available) {
    throw new OrchError(
      "worker_unavailable",
      `Worker "${profile.id}" is not available: ${av.reasons.join("; ")}.`,
      av.reasons[0] ?? "A hard routing filter excluded it.",
      av.cooldown_until ? `Reroute to a suggested worker, or wait until ${av.cooldown_until}.` : "Reroute to a suggested worker, or fix the reason above.",
      { reasons: av.reasons, cooldown_until: av.cooldown_until },
    );
  }

  const warnings: string[] = [];
  if (health.warnings?.length) warnings.push(...health.warnings);
  if (profile.pool) {
    const b = budgetStatus(db, config, profile.pool);
    if (b?.state === "warn") warnings.push(`${profile.pool} budget at ${Math.round(b.pct * 100)}% ($${b.spent_usd.toFixed(2)} of $${b.monthly_usd}).`);
    if (b?.state === "blocked" && input.override_budget) warnings.push(`${profile.pool} budget exceeded; dispatched with the user's override.`);
  }

  // Base snapshot (FR-GIT-1) or chained/review bases.
  let baseCommit: string;
  let sourceHead: string;
  let reviewRange: { base: string; head: string } | undefined;
  if (mode === "review") {
    if (!input.review_of) throw new OrchError("invalid_input", 'mode "review" needs review_of (the job id to review).', "Missing review_of.", "Pass review_of: <job_id>.");
    const rj = requireJob(db, input.review_of);
    if (rj.repo_root !== repoRoot) throw new OrchError("invalid_input", `Job ${rj.id} belongs to ${rj.repo_root}, not ${repoRoot}.`, "Wrong repository.", "Use the same repo_path as the reviewed job.");
    const head = headCheckpoint(db, rj);
    baseCommit = head;
    sourceHead = rj.source_head ?? rj.base_commit;
    reviewRange = { base: rj.base_commit, head };
  } else if (!input.base_ref || input.base_ref === "HEAD") {
    const snap = await createSnapshot(repoRoot, loaded.paths.tmp, "dispatch");
    baseCommit = snap.baseCommit;
    sourceHead = snap.sourceHead;
    warnings.push(...snap.warnings);
  } else if (input.base_ref.startsWith("job:")) {
    const pj = requireJob(db, input.base_ref.slice(4));
    if (pj.repo_root !== repoRoot) throw new OrchError("invalid_input", `Job ${pj.id} belongs to another repository.`, "Chained jobs must share a repo.", "Use the same repo_path.");
    if (pj.final_action === "discard") throw new OrchError("invalid_input", `Job ${pj.id} was discarded; its commits are gone.`, "Cannot chain on a discarded job.", "Chain on a live job or use HEAD.");
    baseCommit = headCheckpoint(db, pj);
    sourceHead = pj.source_head ?? pj.base_commit;
  } else {
    const c = await revParse(repoRoot, input.base_ref);
    if (!c) throw new OrchError("invalid_input", `base_ref "${input.base_ref}" does not resolve to a commit.`, "Unknown ref.", 'Use "HEAD", a branch, tag or sha, or "job:<id>".');
    baseCommit = c;
    sourceHead = c;
  }

  // Parse + lint (FR-WO-2): errors block unless force.
  const parsed = parseWorkOrder(input.work_order);
  const files = await lsTree(repoRoot, baseCommit);
  const pkgText = await showFile(repoRoot, baseCommit, "package.json");
  let pkg: Record<string, unknown> | null = null;
  try {
    pkg = pkgText ? (JSON.parse(pkgText) as Record<string, unknown>) : null;
  } catch {
    pkg = null;
  }
  const network = input.network ?? project.network;
  const lint = lintWorkOrder({
    text: input.work_order, parsed, files, packageJson: pkg, mode, tier: input.tier, network, images,
    vision: profile.capabilities.vision, expectations: input.expectations,
  });
  if (lint.errors.length && !input.force) {
    throw new OrchError(
      "lint_failed",
      `The work order has ${lint.errors.length} lint error(s); nothing was dispatched.`,
      "The work order lacks precision the worker needs (see details.lint).",
      "Fix every error and dispatch again. force: true dispatches anyway (discouraged; recorded).",
      { lint },
    );
  }
  if (input.force && lint.errors.length) warnings.push(`Dispatched with force despite ${lint.errors.length} lint error(s).`);
  const contextFiles = input.context_files ?? [];
  const fileSet = new Set(files);
  for (const f of contextFiles) if (!fileSet.has(f)) warnings.push(`context file ${f} is not in the base snapshot`);

  const checks = resolveChecks(input.checks, project.checks, parsed.verificationCommands);

  let id = newJobId();
  for (let i = 0; i < 20 && (getJob(db, id) || (await branchExists(repoRoot, `orch/${id}`)) || exists(worktreePath(home, repoRoot, id))); i++) id = newJobId();
  const branch = `orch/${id}`;
  const wt = worktreePath(home, repoRoot, id);
  const model = input.model ?? profile.model;
  const effort = effortFor(profile, input.tier, input.effort);
  const timeoutMin = input.timeout_min ?? config.limits.round_timeout_min;

  const options: JobOptions = {
    images, context_files: contextFiles, force: !!input.force, override_budget: !!input.override_budget, lint,
    no_new_deps: forbidsNewDependencies(parsed), acceptance_ids: parsed.acceptance.map((a) => a.id),
    dispatch_input: { ...input, work_order: undefined },
  };
  if (reviewRange) options.review_range = reviewRange;
  if (profile.harness === "opencode" && effort) options.variant = effort;

  const jdir = jobDir(home, id);
  ensureDir(jdir);
  fs.writeFileSync(path.join(jdir, "work-order.md"), input.work_order);
  writeJson(path.join(jdir, "expectations.json"), input.expectations);
  writeJson(path.join(jdir, "report.schema.json"), REPORT_JSON_SCHEMA);
  writeJson(path.join(jdir, "job.json"), { id, ...input, work_order: "(see work-order.md)", repo_root: repoRoot, base_commit: baseCommit, branch, worktree: wt });
  const prompt = assemblePrompt({
    jobId: id, round: 1, mode, harness: profile.harness, body: input.work_order, contextFiles,
    sharedExpectations: input.expectations, acceptanceIds: options.acceptance_ids, reviewRange,
    reviewChecklist: mode === "review" ? G4_CHECKLIST : undefined,
  });
  ensureDir(roundDir(home, id, 1));
  fs.writeFileSync(path.join(roundDir(home, id, 1), "prompt.md"), prompt);

  const now = nowIso();
  const scope = mode === "implement" ? parsed.scope : { allow: [], deny: parsed.scope.deny, new_files: [] };
  db.tx(() => {
    db.run(
      `INSERT INTO jobs (id, repo_root, title, category, tier, mode, worker, model, effort, status, priority, base_ref, base_commit, source_head,
         branch, worktree, scope_json, checks_json, expectations_json, network, timeout_min, privacy, pool, review_of, options_json,
         routing_rationale, parent_job_id, idempotency_key, created_at, updated_at)
       VALUES (@id, @repo, @title, @category, @tier, @mode, @worker, @model, @effort, 'queued', @priority, @base_ref, @base, @src,
         @branch, @wt, @scope, @checks, @exp, @network, @timeout, @privacy, @pool, @review_of, @options, @rationale, @parent, @idem, @now, @now)`,
      {
        id, repo: repoRoot, title: input.title, category: input.category, tier: input.tier, mode, worker: profile.id, model, effort,
        priority: input.priority ?? 0, base_ref: input.base_ref ?? "HEAD", base: baseCommit, src: sourceHead, branch, wt,
        scope: JSON.stringify(scope), checks: JSON.stringify(checks), exp: JSON.stringify(input.expectations), network: network ? 1 : 0,
        timeout: timeoutMin, privacy, pool: profile.pool ?? null, review_of: input.review_of ?? null, options: JSON.stringify(options),
        rationale: input.routing_rationale, parent: input.parent_job_id ?? null, idem: input.idempotency_key ?? null, now,
      },
    );
    db.run("INSERT INTO rounds (job_id, n, kind, status, queued_at, options_json) VALUES (?, 1, 'initial', 'queued', ?, '{}')", [id, now]);
  });
  tick(ctx);
  const job = getJob(db, id)!;
  return {
    job_id: id, status: job.status, worktree: wt, branch, base_commit: baseCommit, lint, queue_position: queuePosition(ctx, job),
    worker: profile.id, model, effort, checks: checks.map((c) => c.name), warnings,
  };
}

// ---------------------------------------------------------------------------
// QA fixes (fix budget, §9.5)
// ---------------------------------------------------------------------------

export interface FixBudget {
  lines: number;
  files: number;
  limit_lines: number;
  limit_files: number;
  new_files: string[];
  dependency_files: string[];
  exceeded: boolean;
  committed_round?: number;
}

export function fixBudget(ctx: Ctx, job: JobRow): FixBudget {
  const rows = ctx.db.all<RoundRow>("SELECT * FROM rounds WHERE job_id = ? AND kind = 'qa_fix' ORDER BY n", [job.id]);
  const files = new Set<string>();
  const newFiles = new Set<string>();
  const depFiles = new Set<string>();
  let lines = 0;
  for (const r of rows) {
    lines += (r.lines_added ?? 0) + (r.lines_deleted ?? 0);
    const o = roundOptions(r) as { fix_files?: string[]; new_files?: string[]; dep_files?: string[] };
    for (const f of o.fix_files ?? []) files.add(f);
    for (const f of o.new_files ?? []) newFiles.add(f);
    for (const f of o.dep_files ?? []) depFiles.add(f);
  }
  const lim = ctx.loaded.config.qa.fix_budget;
  return {
    lines, files: files.size, limit_lines: lim.lines, limit_files: lim.files, new_files: [...newFiles], dependency_files: [...depFiles],
    exceeded: lines > lim.lines || files.size > lim.files || newFiles.size > 0 || depFiles.size > 0,
  };
}

/**
 * Commit Claude's uncommitted edits in the job worktree as a `qa_fix` round
 * (author `claude`) and report the fix-budget usage (FR-QA-5, §9.5).
 */
export async function commitPendingFixes(ctx: Ctx, job: JobRow): Promise<FixBudget | null> {
  if (!exists(job.worktree)) return null;
  if (["queued", "preparing", "running", "collecting"].includes(job.status)) return null;
  const artifacts = jobOptions(job).setup_artifacts ?? [];
  if (!(await dirtyPaths(job.worktree, artifacts)).length) return fixBudget(ctx, job);
  const last = latestRound(ctx.db, job.id)!;
  const n = last.n + 1;
  const now = nowIso();
  ctx.db.run(
    "INSERT INTO rounds (job_id, n, kind, status, queued_at, started_at, ended_at, options_json) VALUES (?, ?, 'qa_fix', 'collecting', ?, ?, ?, '{}')",
    [job.id, n, now, now, now],
  );
  const prev = previousCheckpoint(ctx.db, job, n);
  const cp = await checkpoint(job.worktree, { jobId: job.id, n, actor: "claude", exclude: artifacts });
  const stats = await diffStat(job.worktree, prev, cp.commit);
  const rdir = roundDir(ctx.loaded.home, job.id, n);
  ensureDir(rdir);
  fs.writeFileSync(path.join(rdir, "diff.patch"), prev === cp.commit ? "" : await diffPatch(job.worktree, prev, cp.commit));
  const opts = {
    fix_files: stats.map((s) => s.path),
    new_files: stats.filter((s) => s.change === "added").map((s) => s.path),
    dep_files: stats.filter((s) => isLockfile(s.path) || isManifest(s.path)).map((s) => s.path),
  };
  ctx.db.run(
    `UPDATE rounds SET status = 'completed', checkpoint_commit = ?, files_changed = ?, lines_added = ?, lines_deleted = ?, options_json = ? WHERE job_id = ? AND n = ?`,
    [cp.commit, stats.length, stats.reduce((s, x) => s + x.added, 0), stats.reduce((s, x) => s + x.deleted, 0), JSON.stringify(opts), job.id, n],
  );
  const budget = fixBudget(ctx, job);
  ctx.db.run("UPDATE rounds SET fix_budget_exceeded = ? WHERE job_id = ? AND n = ?", [budget.exceeded ? 1 : 0, job.id, n]);
  touchJob(ctx.db, job.id);
  return { ...budget, committed_round: n };
}

// ---------------------------------------------------------------------------
// revise_job
// ---------------------------------------------------------------------------

export interface ReviseInput {
  job_id: string;
  revision_order: string;
  expectations_update?: Expectation[];
  fresh_session?: boolean;
  effort?: string;
  timeout_min?: number;
  override_round_limit?: string;
}

export async function reviseJob(ctx: Ctx, input: ReviseInput) {
  return withJobLock(input.job_id, async () => {
    const { db, loaded } = ctx;
    const job = requireJob(db, input.job_id);
    const profile = workerProfile(loaded.config, job.worker);
    if (!profile) throw new OrchError("unknown_worker", `Worker "${job.worker}" is no longer configured.`, "The profile was removed from config.", "Reassign the work to a configured worker.");
    const last = latestWorkerRound(db, job.id);
    if (!["needs_review", "failed"].includes(job.status)) {
      throw new OrchError("invalid_state", `Job ${job.id} is ${job.status}.`, "A revision can only follow a finished round (needs_review) or a retryable failure.",
        job.status === "finalized" ? "The job is finalized; dispatch a new job instead." : "Wait for the round to finish (wait_jobs), then revise.");
    }
    if (job.status === "failed" && last?.error_class && !RETRYABLE_CLASSES.includes(last.error_class)) {
      throw new OrchError("not_retryable", `Job ${job.id} failed with ${last.error_class}, which a revision cannot fix.`, last.error_message ?? last.error_class,
        last.error_class === "setup_failed" ? "Fix the project's setup commands, then dispatch again." : "Reassign to another worker (dispatch a new job) or escalate to the user.");
    }
    if (!exists(job.worktree)) throw new OrchError("invalid_state", `The worktree of ${job.id} no longer exists.`, "It was removed manually or finalized.", "Dispatch a new job.");

    const fix = await commitPendingFixes(ctx, job);
    const revisions = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM rounds WHERE job_id = ? AND kind = 'revision'", [job.id])?.c ?? 0;
    const max = loaded.config.qa.max_revision_rounds;
    if (revisions >= max && !input.override_round_limit) {
      throw new OrchError("round_limit", `Job ${job.id} already had ${revisions} revision round(s); the limit is ${max}.`,
        "Repeated revisions suggest the wrong worker or approach.",
        "Reassign: dispatch a v2 work order to the next worker on the ladder (with a 'Previous attempt' section), or escalate to the user. Pass override_round_limit with a reason only if the user agreed.");
    }

    const after = last?.n ?? 0;
    const qaRounds = db.all<RoundRow>("SELECT * FROM rounds WHERE job_id = ? AND kind = 'qa_fix' AND n > ? ORDER BY n", [job.id, after]);
    const changed = new Set<string>();
    for (const r of qaRounds) for (const f of (roundOptions(r) as { fix_files?: string[] }).fix_files ?? []) changed.add(f);

    let expectations = jobExpectations(job);
    if (input.expectations_update?.length) {
      const byId = new Map(expectations.map((e) => [e.id, e]));
      for (const e of input.expectations_update) byId.set(e.id, e);
      expectations = [...byId.values()];
      db.run("UPDATE jobs SET expectations_json = ? WHERE id = ?", [JSON.stringify(expectations), job.id]);
      writeJson(path.join(jobDir(loaded.home, job.id), "expectations.json"), expectations);
    }
    const n = (latestRound(db, job.id)?.n ?? 0) + 1;
    const opts = jobOptions(job);
    const prompt = assemblePrompt({
      jobId: job.id, round: n, mode: job.mode, harness: profile.harness, body: input.revision_order,
      changedByOrchestrator: [...changed], sharedExpectations: expectations, acceptanceIds: opts.acceptance_ids ?? [],
    });
    const rdir = roundDir(loaded.home, job.id, n);
    ensureDir(rdir);
    fs.writeFileSync(path.join(rdir, "prompt.md"), prompt);
    fs.writeFileSync(path.join(rdir, "revision-order.md"), input.revision_order);

    const warnings: string[] = [];
    if (!/^\s*\d+\.\s/m.test(input.revision_order)) warnings.push("The revision order has no numbered defects (FR-QA-7).");
    if (!/[\w./-]+\.\w+:\d+/.test(input.revision_order)) warnings.push("No `path:line` locations found in the revision order (FR-QA-7).");
    const sessionId = input.fresh_session ? null : last?.session_id ?? null;
    if (!input.fresh_session && !sessionId) warnings.push("No worker session id was recorded; the revision starts a fresh session.");
    if (input.override_round_limit) warnings.push(`Round limit overridden: ${input.override_round_limit}`);

    const roundOpts = { fresh_session: !!input.fresh_session || !sessionId, effort: input.effort, timeout_min: input.timeout_min, resume_session: sessionId };
    const now = nowIso();
    db.tx(() => {
      db.run("INSERT INTO rounds (job_id, n, kind, status, queued_at, session_id, options_json) VALUES (?, ?, 'revision', 'queued', ?, ?, ?)", [
        job.id, n, now, sessionId, JSON.stringify(roundOpts),
      ]);
      db.run("UPDATE jobs SET status = 'queued', cancel_requested = 0, updated_at = ? WHERE id = ?", [now, job.id]);
    });
    tick(ctx);
    const after2 = getJob(db, job.id)!;
    return {
      job_id: job.id, round: n, status: after2.status, resumes_session: sessionId, orchestrator_changed_files: [...changed],
      fix_budget: fix, fix_budget_exceeded: fix?.exceeded ?? false, warnings,
    };
  });
}

// ---------------------------------------------------------------------------
// cancel_job
// ---------------------------------------------------------------------------

export async function cancelJob(ctx: Ctx, jobId: string, reason: string) {
  const { db } = ctx;
  const job = requireJob(db, jobId);
  if (job.status === "finalized" || job.status === "cancelled") return { job_id: jobId, status: job.status, note: `already ${job.status}` };
  if (job.status === "needs_review" || job.status === "failed") {
    return { job_id: jobId, status: job.status, note: "nothing is running; use finalize_job(action='discard') to remove the job" };
  }
  const now = nowIso();
  if (job.status === "queued") {
    db.tx(() => {
      db.run("UPDATE rounds SET status = 'cancelled', error_class = 'cancelled', error_message = ?, ended_at = ? WHERE job_id = ? AND status = 'queued'", [
        `cancelled: ${reason}`, now, jobId,
      ]);
      db.run("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ?", [now, jobId]);
    });
    return { job_id: jobId, status: "cancelled" };
  }
  db.run("UPDATE jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?", [now, jobId]);
  const active = db.get<RoundRow>("SELECT * FROM rounds WHERE job_id = ? AND status IN ('preparing','running','collecting') ORDER BY n DESC LIMIT 1", [jobId]);
  if (active) db.run("UPDATE rounds SET error_message = ? WHERE job_id = ? AND n = ?", [`cancelled: ${reason}`, jobId, active.n]);
  if (active?.worker_pgid) {
    try {
      process.kill(-active.worker_pgid, "SIGTERM");
    } catch {
      /* already gone; the runner notices cancel_requested */
    }
  }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const j = getJob(db, jobId)!;
    if (!["preparing", "running", "collecting"].includes(j.status)) return { job_id: jobId, status: j.status };
    await new Promise((r) => setTimeout(r, 250));
  }
  return { job_id: jobId, status: "cancelling", note: "termination signalled; the runner escalates to SIGKILL after the grace period" };
}

// ---------------------------------------------------------------------------
// finalize_job (§11.6, FR-GIT-4, FR-QA-9)
// ---------------------------------------------------------------------------

export interface FinalizeInput {
  job_id: string;
  action?: "apply" | "branch" | "discard";
  keep_worktree?: boolean;
}

async function previewChecks(ctx: Ctx, job: JobRow, patchFile: string): Promise<{ ok: boolean; conflicts?: string[]; results?: CheckResult[]; note?: string }> {
  const { loaded } = ctx;
  const { project } = loadProjectConfig(job.repo_root);
  const checks = jobChecks(job);
  const snap = await createSnapshot(job.repo_root, loaded.paths.tmp, `preview for ${job.id}`);
  const pwt = path.join(loaded.paths.tmp, `preview-${job.id}-${Date.now().toString(36)}`);
  await addDetachedWorktree(job.repo_root, pwt, snap.baseCommit);
  try {
    const ap = await applyPatch(pwt, patchFile);
    if (!ap.ok) return { ok: false, conflicts: ap.conflicts };
    if (!checks.length) return { ok: true, note: "no checks configured; preview only verified that the patch applies" };
    const env = workerBaseEnv(project.env_passthrough).env;
    const setup = await runSetup({
      repoRoot: job.repo_root, wt: pwt, project, logFile: path.join(jobDir(loaded.home, job.id), "preview", "setup.log"),
      timeoutMs: loaded.config.limits.setup_timeout_min * 60_000, env,
    });
    if (!setup.ok) return { ok: false, note: `preview setup failed: ${setup.error}` };
    const results: CheckResult[] = [];
    for (const c of checks) {
      results.push(await runCheck(c, { cwd: pwt, env, logFile: path.join(jobDir(loaded.home, job.id), "preview", `${c.name}.log`), defaultTimeoutMin: loaded.config.limits.check_timeout_min, tailLines: 20 }));
    }
    return { ok: results.every((r) => r.status === "pass"), results };
  } finally {
    await removeWorktree(job.repo_root, pwt);
  }
}

/**
 * Salvage path: a round that failed after doing the work (stalled or timed out at report time)
 * can still be applied once Claude has QA'd the checkpoint and recorded accept / accept_with_fixes
 * for the latest worker round, instead of redoing the round or merging the branch by hand.
 */
function acceptedAfterFailure(db: Ctx["db"], job: JobRow): boolean {
  const lw = latestWorkerRound(db, job.id);
  if (!lw) return false;
  const qa = db.get<{ verdict: string }>("SELECT verdict FROM qa WHERE job_id = ? AND n >= ? ORDER BY n DESC LIMIT 1", [job.id, lw.n]);
  return qa?.verdict === "accept" || qa?.verdict === "accept_with_fixes";
}

export async function finalizeJob(ctx: Ctx, input: FinalizeInput) {
  return withJobLock(input.job_id, async () => {
    const { db, loaded } = ctx;
    const action = input.action ?? "apply";
    const job = requireJob(db, input.job_id);
    if (job.status === "finalized") throw new OrchError("invalid_state", `Job ${job.id} is already finalized (${job.final_action}).`, "Finalize runs once.", "Nothing to do.");
    if (["queued", "preparing", "running", "collecting"].includes(job.status)) {
      throw new OrchError("invalid_state", `Job ${job.id} is ${job.status}.`, "A worker round is still pending or running.", "Wait for it (wait_jobs) or cancel_job first.");
    }
    if (action === "apply" && job.status !== "needs_review" && !(job.status === "failed" && acceptedAfterFailure(db, job))) {
      throw new OrchError("invalid_state", `Job ${job.id} is ${job.status}; only a reviewed job (needs_review) can be applied.`, "The last round did not complete.",
        job.status === "failed"
          ? "If the checkpointed code is complete (e.g. the worker stalled or timed out while writing its report), QA it (get_diff, run_checks), record_qa with verdict accept or accept_with_fixes for that round, then finalize_job(action='apply') again. Otherwise use 'branch' or 'discard'."
          : "Use finalize_job(action='branch') to keep the partial work for manual review, or 'discard'.");
    }
    if (action === "apply" && job.mode !== "implement") {
      throw new OrchError("invalid_state", `Job ${job.id} is a ${job.mode} job; there is nothing to apply.`, "Read-only jobs produce findings, not changes.", "Use finalize_job(action='discard').");
    }
    const fix = action !== "discard" ? await commitPendingFixes(ctx, job) : null;
    const jdir = jobDir(loaded.home, job.id);
    const head = headCheckpoint(db, job);
    const now = nowIso();
    const cleanup = async (keepBranch: boolean) => {
      const out: { worktree_removed: boolean; branch_deleted: boolean; note?: string } = { worktree_removed: false, branch_deleted: false };
      if (!input.keep_worktree && exists(job.worktree)) {
        const rm = await removeWorktree(job.repo_root, job.worktree);
        out.worktree_removed = rm.removed;
        if (!rm.removed) out.note = rm.locked ? `worktree is locked: ${rm.error}` : rm.error;
      }
      if (!keepBranch && !input.keep_worktree) out.branch_deleted = await deleteBranch(job.repo_root, job.branch);
      return out;
    };
    const markFinal = (final: string) =>
      db.run("UPDATE jobs SET status = 'finalized', final_action = ?, finalized_at = ?, updated_at = ? WHERE id = ?", [final, now, now, job.id]);

    if (action === "discard") {
      const cleaned = await cleanup(false);
      markFinal("discard");
      return { job_id: job.id, action, cleaned };
    }

    const stats = head === job.base_commit ? [] : await diffStat(job.repo_root, job.base_commit, head);
    const files = stats.map((s) => s.path);
    const merge_command = `git diff --binary ${job.base_commit} ${job.branch} | git apply`;
    if (action === "branch") {
      const cleaned = await cleanup(true);
      markFinal("branch");
      return {
        job_id: job.id, action, branch: job.branch, base_commit: job.base_commit, head, files,
        merge_command, note: "A plain merge would also replay the synthetic snapshot commit when the base was a dirty tree; use merge_command.",
        cleaned, fix_budget: fix,
      };
    }

    // apply: conflict-checked, all-or-nothing, onto the working tree; the index is untouched.
    const patchFile = path.join(jdir, "final.patch");
    fs.writeFileSync(patchFile, head === job.base_commit ? "" : await diffPatch(job.repo_root, job.base_commit, head, { binary: true }));
    let drift: Drift | null = null;
    try {
      drift = await computeDrift(job.repo_root, job.source_head ?? job.base_commit, files);
    } catch {
      drift = null;
    }
    let preview: Awaited<ReturnType<typeof previewChecks>> | null = null;
    if (drift && drift.overlapping_files.length && files.length) {
      preview = await previewChecks(ctx, job, patchFile);
      if (!preview.ok) {
        throw new OrchError(
          "preview_failed",
          preview.conflicts?.length
            ? `Your branch moved and the job patch no longer applies on top of it (conflicts: ${preview.conflicts.join(", ")}). Nothing was applied.`
            : `Your branch moved (${drift.commits_since_base} commit(s) touch ${drift.overlapping_files.join(", ")}) and the job's checks fail on the preview (your HEAD + the job patch). Nothing was applied.`,
          "Commits made since dispatch overlap the job's files.",
          "Use finalize_job(action='branch') to merge manually, or revise/redispatch the job on the new HEAD.",
          { drift, preview: { conflicts: preview.conflicts, note: preview.note, results: preview.results?.map((r) => ({ name: r.name, status: r.status, tail: r.tail.slice(-1500) })) } },
        );
      }
    }
    const check = await applyPatch(job.repo_root, patchFile, { check: true });
    if (!check.ok) {
      throw new OrchError(
        "apply_conflicts",
        `The job's changes conflict with your working tree (${check.conflicts.join(", ") || "see details"}). Nothing was applied.`,
        "You have uncommitted or committed edits to the same lines.",
        "Use finalize_job(action='branch') to keep orch/<job_id> and merge manually, or resolve your local edits and finalize again.",
        { conflicts: check.conflicts, git: check.stderr.slice(0, 2000), drift },
      );
    }
    const applied = await applyPatch(job.repo_root, patchFile);
    if (!applied.ok) {
      throw new OrchError("apply_failed", `git apply failed after a clean check: ${applied.stderr.slice(0, 500)}`, "The working tree changed between check and apply.", "Run finalize_job again, or use action='branch'.", { conflicts: applied.conflicts });
    }
    const cleaned = await cleanup(false);
    markFinal("apply");
    return {
      job_id: job.id, action, applied_files: files, totals: { files: stats.length, added: stats.reduce((s, x) => s + x.added, 0), deleted: stats.reduce((s, x) => s + x.deleted, 0) },
      uncommitted: true, patch_path: patchFile, drift, preview: preview ? { ok: preview.ok, note: preview.note, checks: preview.results?.map((r) => ({ name: r.name, status: r.status })) } : null,
      undo: `git apply -R --binary ${patchFile}`, review: "git diff", cleaned, fix_budget: fix,
    };
  });
}

// ---------------------------------------------------------------------------
// record_qa (FR-QA-4)
// ---------------------------------------------------------------------------

export interface RecordQaInput {
  job_id: string;
  round: number;
  verdict: Verdict;
  gates: Record<string, "pass" | "fail" | "n/a">;
  expectations: { id: string; result: "met" | "partial" | "missed" | "diverged_ok"; evidence: string }[];
  defects: { severity: string; category: string; path?: string; description: string }[];
  notes: string;
}

const NEXT_BY_VERDICT: Record<Verdict, string> = {
  accept: "finalize_job(action='apply'), then report to the user.",
  accept_with_fixes: "Make the small fixes in the worktree (≤ fix budget), run_checks, then finalize_job(action='apply').",
  revise: "revise_job with a numbered revision order (same session).",
  reassign: "Dispatch a v2 work order to the next worker on the ladder with a 'Previous attempt' section, then discard this job (ask the user before discarding completed work).",
  reject: "Ask the user about the requirement; discard after they agree.",
};

export async function recordQa(ctx: Ctx, input: RecordQaInput) {
  return withJobLock(input.job_id, async () => {
    const { db, loaded } = ctx;
    const job = requireJob(db, input.job_id);
    const fix = await commitPendingFixes(ctx, job);
    const rounds = getRounds(db, job.id);
    if (!rounds.some((r) => r.n === input.round)) {
      throw new OrchError("invalid_input", `Job ${job.id} has no round ${input.round}.`, "Wrong round number.", `Use one of: ${rounds.map((r) => r.n).join(", ")}.`);
    }
    const budget = fix ?? fixBudget(ctx, job);
    const now = nowIso();
    db.run(
      `INSERT INTO qa (job_id, n, verdict, gates_json, expectations_json, defects_json, claude_fix_lines, claude_fix_files, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, n) DO UPDATE SET verdict = excluded.verdict, gates_json = excluded.gates_json, expectations_json = excluded.expectations_json,
         defects_json = excluded.defects_json, claude_fix_lines = excluded.claude_fix_lines, claude_fix_files = excluded.claude_fix_files,
         notes = excluded.notes, created_at = excluded.created_at`,
      [job.id, input.round, input.verdict, JSON.stringify(input.gates), JSON.stringify(input.expectations), JSON.stringify(input.defects),
        budget.lines, budget.files, input.notes, now],
    );
    const qaDir = path.join(jobDir(loaded.home, job.id), "qa");
    ensureDir(qaDir);
    const notesPath = path.join(qaDir, `round-${input.round}.json`);
    writeJson(notesPath, { ...input, recorded_at: now, fix_budget: budget });
    touchJob(db, job.id);
    const missing = ["G0", "G1", "G2", "G3", "G4", "G5", "G6"].filter((g) => !(g in input.gates));
    return {
      ok: true, job_id: job.id, round: input.round, verdict: input.verdict, notes_path: notesPath, fix_budget: budget,
      fix_budget_exceeded: budget.exceeded, next_step: NEXT_BY_VERDICT[input.verdict],
      warnings: [
        ...(missing.length ? [`gates not recorded: ${missing.join(", ")}`] : []),
        ...(budget.exceeded && input.verdict === "accept_with_fixes" ? ["Claude's fixes exceed the fix budget; send a revision next time instead (FR-QA-5)."] : []),
      ],
    };
  });
}

/** Uncommitted edits in a job worktree (Claude's pending QA fixes), ignoring setup outputs. */
export async function pendingPaths(job: JobRow): Promise<string[]> {
  return exists(job.worktree) ? dirtyPaths(job.worktree, jobOptions(job).setup_artifacts ?? []) : [];
}

export function readWorkOrder(ctx: Ctx, job: JobRow): string {
  return readText(path.join(jobDir(ctx.loaded.home, job.id), "work-order.md")) ?? "";
}

export type { WorkerProfile };
