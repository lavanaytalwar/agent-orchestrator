import path from "node:path";
import type { Expectation, Scope } from "../core/types.js";
import type { WorkerReport } from "../workorder/report.js";
import { diffPatch, diffStat, totals, type FileStat } from "../git/diff.js";
import { git, showFile } from "../git/git.js";
import { compileScope } from "../git/scope.js";
import { computeDrift, type Drift } from "../git/finalize.js";
import { parseUnifiedDiff } from "./unidiff.js";
import { detectRedFlags, type RedFlag } from "./redflags.js";
import { diffPackageSets, isLockfile, parseLockfile, type DependencyDiff } from "./lockfiles.js";
import { redact } from "../security/redact.js";
import { normalizeCommand } from "../util/text.js";

export interface BriefFile {
  path: string;
  old_path?: string;
  change: string;
  added: number;
  deleted: number;
  in_scope: boolean;
  reason?: string;
}

export interface Mismatch {
  type: "claimed_not_changed" | "unreported_change" | "claimed_pass_but_fails" | "inconsistent_status" | "missing_acceptance_items";
  path?: string;
  detail?: string;
  check?: string;
}

export interface ChecksSummary {
  ran_at: string;
  round: number;
  all_passed: boolean;
  results: { name: string; status: string; baseline: string | null }[];
}

export interface QaBrief {
  round: number;
  status: string;
  report_valid: boolean;
  report_errors?: string[];
  files: BriefFile[];
  files_truncated?: number;
  totals: { files: number; added: number; deleted: number };
  round_totals: { files: number; added: number; deleted: number };
  footprint_vs_prediction: { files: string; added: string; verdict: "ok" | "over" | "under" } | null;
  scope_violations: { path: string; reason: string; detail?: string }[];
  red_flags: RedFlag[];
  red_flag_counts: Record<string, number>;
  report_mismatches: Mismatch[];
  dependencies: DependencyDiff[];
  drift: Drift | null;
  sandbox_denials: number;
  checks_last: ChecksSummary | null;
}

export interface BriefInput {
  repoRoot: string;
  wt: string;
  baseCommit: string;
  prevCommit: string;
  headCommit: string;
  round: number;
  status: string;
  report: WorkerReport | null;
  reportErrors: string[];
  scope: Scope;
  protectedPaths: string[];
  expectations: Expectation[];
  acceptanceIds: string[];
  noNewDeps: boolean;
  driftSince: string | null;
  denials: number;
  mode: "implement" | "research" | "review";
}

const MAX_FILES = 150;

function normPath(p: string, wt: string): string {
  let q = p.trim().replace(/^\.\//, "");
  if (path.isAbsolute(q)) {
    const rel = path.relative(wt, q);
    if (!rel.startsWith("..")) q = rel;
    else {
      // macOS /private/tmp vs /tmp aliasing
      const rel2 = path.relative(wt.replace(/^\/private/, ""), q.replace(/^\/private/, ""));
      if (!rel2.startsWith("..")) q = rel2;
    }
  }
  return q.split(path.sep).join("/");
}

/** Parse "≈4 files, ≈150 added lines" style footprint predictions. */
export function parseFootprint(statement: string): { files?: number; added?: number } {
  const files = /(?:≈|~|about|approx\.?|around)?\s*(\d+)\s*(?:files?|paths?)/i.exec(statement);
  const added = /(?:≈|~|about|approx\.?|around)?\s*(\d+)\s*(?:added\s+)?(?:lines?|loc)\b/i.exec(statement);
  const out: { files?: number; added?: number } = {};
  if (files) out.files = Number(files[1]);
  if (added) out.added = Number(added[1]);
  return out;
}

export function footprintVerdict(pred: { files?: number; added?: number }, actual: { files: number; added: number }): QaBrief["footprint_vs_prediction"] {
  if (pred.files === undefined && pred.added === undefined) return null;
  const within = (a: number, p: number, slackAbs: number) => Math.abs(a - p) <= Math.max(slackAbs, p * 0.5);
  let verdict: "ok" | "over" | "under" = "ok";
  if (pred.files !== undefined && !within(actual.files, pred.files, 2)) verdict = actual.files > pred.files ? "over" : "under";
  if (verdict === "ok" && pred.added !== undefined && !within(actual.added, pred.added, 20)) verdict = actual.added > pred.added ? "over" : "under";
  return {
    files: `${actual.files} vs ${pred.files !== undefined ? `≈${pred.files}` : "?"}`,
    added: `${actual.added} vs ${pred.added !== undefined ? `≈${pred.added}` : "?"}`,
    verdict,
  };
}

/** Sizes of files at a commit, via one `git ls-tree -l` call. */
async function blobSizes(wt: string, commit: string, paths: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (!paths.length) return sizes;
  for (let i = 0; i < paths.length; i += 500) {
    const chunk = paths.slice(i, i + 500);
    const out = await git(["ls-tree", "-l", "-z", commit, "--", ...chunk], { cwd: wt });
    for (const entry of out.split("\0")) {
      const m = /^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/s.exec(entry);
      if (m) sizes.set(m[2]!, Number(m[1]));
    }
  }
  return sizes;
}

/** Strip `/bin/zsh -lc '…'` wrappers and `cd <dir> &&` prefixes so claims match checks. */
export function canonicalCommand(cmd: string): string {
  let c = normalizeCommand(cmd);
  const wrap = /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(c);
  if (wrap) c = normalizeCommand(wrap[2]!);
  c = c.replace(/^cd\s+\S+\s*&&\s*/, "");
  return c;
}

export function commandsMatch(a: string, b: string): boolean {
  const x = canonicalCommand(a);
  const y = canonicalCommand(b);
  return x === y || x.endsWith(` && ${y}`) || y.endsWith(` && ${x}`);
}

/**
 * The last reported run of each distinct command. Workers often reproduce a failure first
 * (exit 1) and verify the fix afterwards (exit 0); only the final run reflects the result.
 */
export function lastRuns(report: WorkerReport): WorkerReport["commands_run"] {
  const last = new Map<string, WorkerReport["commands_run"][number]>();
  for (const c of report.commands_run) {
    const key = canonicalCommand(c.command);
    last.delete(key);
    last.set(key, c);
  }
  return [...last.values()];
}

/** `inconsistent_status`: "completed" while an acceptance item, a step or a command's final run failed. */
export function statusMismatches(report: WorkerReport): Mismatch[] {
  if (report.status !== "completed") return [];
  const out: Mismatch[] = [];
  const unmet = report.acceptance.filter((a) => !a.met).map((a) => a.id);
  const failedSteps = report.steps.filter((s) => s.status === "failed").map((s) => s.step);
  const failedCmds = lastRuns(report).filter((c) => c.exit_code !== null && c.exit_code !== 0).map((c) => c.command);
  if (unmet.length) out.push({ type: "inconsistent_status", detail: `status "completed" but acceptance not met: ${unmet.join(", ")}` });
  if (failedSteps.length) out.push({ type: "inconsistent_status", detail: `status "completed" but step(s) failed: ${failedSteps.join(", ")}` });
  if (failedCmds.length) {
    out.push({ type: "inconsistent_status", detail: `status "completed" but the final run of reported command(s) exited non-zero: ${failedCmds.slice(0, 5).join("; ")}` });
  }
  return out;
}

/** Server-computed QA facts after a round (§9.1, FR-QA-1). */
export async function computeBrief(input: BriefInput): Promise<QaBrief> {
  const scope = compileScope(input.scope, input.protectedPaths);
  const cumulative: FileStat[] = await diffStat(input.wt, input.baseCommit, input.headCommit);
  const roundStats: FileStat[] = input.prevCommit === input.headCommit ? [] : await diffStat(input.wt, input.prevCommit, input.headCommit);

  const files: BriefFile[] = [];
  const violations: QaBrief["scope_violations"] = [];
  for (const s of cumulative) {
    let res = scope.check(s.path);
    if (input.mode !== "implement") res = { in_scope: false, reason: "not_allowed" };
    const bf: BriefFile = { path: s.path, change: s.change, added: s.added, deleted: s.deleted, in_scope: res.in_scope };
    if (s.old_path) bf.old_path = s.old_path;
    if (!res.in_scope) {
      bf.reason = input.mode !== "implement" ? "read_only_mode" : res.reason;
      violations.push({ path: s.path, reason: bf.reason! });
    }
    if (s.old_path && input.mode === "implement") {
      const oldRes = scope.check(s.old_path);
      if (!oldRes.in_scope) violations.push({ path: s.old_path, reason: `${oldRes.reason} (renamed away)` });
    }
    files.push(bf);
  }

  // Red flags over the cumulative diff (what would land).
  const patch = input.baseCommit === input.headCommit ? "" : await diffPatch(input.wt, input.baseCommit, input.headCommit);
  const parsed = parseUnifiedDiff(patch.length > 30 * 1024 * 1024 ? patch.slice(0, 30 * 1024 * 1024) : patch);
  const sizes = await blobSizes(input.wt, input.headCommit, cumulative.filter((s) => s.change !== "deleted").map((s) => s.path));
  const rf = detectRedFlags(parsed, { sizes });
  const redFlags = rf.flags.map((f) => (f.excerpt ? { ...f, excerpt: redact(f.excerpt) } : f));
  const counts = { ...rf.counts };
  for (const v of violations) {
    counts.out_of_scope = (counts.out_of_scope ?? 0) + 1;
    if (redFlags.filter((f) => f.type === "out_of_scope").length < 15) redFlags.push({ type: "out_of_scope", path: v.path, detail: v.reason });
  }

  // Dependency diff for lockfiles and package.json (FR-QA-10).
  const dependencies: DependencyDiff[] = [];
  for (const s of cumulative) {
    const base = path.basename(s.path);
    if (!(isLockfile(s.path) || base === "package.json")) continue;
    const before = s.change === "added" ? null : await showFile(input.wt, input.baseCommit, s.old_path ?? s.path);
    const after = s.change === "deleted" ? null : await showFile(input.wt, input.headCommit, s.path);
    const d = diffPackageSets(s.path, before === null ? null : parseLockfile(s.path, before), after === null ? null : parseLockfile(s.path, after));
    if (base === "package.json") {
      if (!d.added.length && !d.changed.length && !d.removed.length) continue;
      d.lockfile = `${s.path} (manifest)`;
      counts.deps_changed = (counts.deps_changed ?? 0) + 1;
      redFlags.push({ type: "deps_changed", path: s.path, detail: "dependency sections changed" });
    }
    dependencies.push(d);
    if (input.noNewDeps && d.added.length) {
      const detail = `new dependencies despite "no new dependencies": ${d.added.slice(0, 10).join(", ")}`;
      violations.push({ path: s.path, reason: "new_dependency", detail });
      counts.out_of_scope = (counts.out_of_scope ?? 0) + 1;
      redFlags.push({ type: "out_of_scope", path: s.path, detail });
    }
  }

  // Report mismatches (round-level claims vs the round diff).
  const mismatches: Mismatch[] = [];
  const roundPaths = new Set<string>();
  for (const s of roundStats) {
    roundPaths.add(s.path);
    if (s.old_path) roundPaths.add(s.old_path);
  }
  if (input.report) {
    const claimed = new Set(input.report.files_changed.map((f) => normPath(f.path, input.wt)));
    for (const c of claimed) if (!roundPaths.has(c)) mismatches.push({ type: "claimed_not_changed", path: c });
    for (const s of roundStats) {
      if (!claimed.has(s.path) && !(s.old_path && claimed.has(s.old_path))) mismatches.push({ type: "unreported_change", path: s.path });
    }
    mismatches.push(...statusMismatches(input.report));
    const reportedIds = new Set(input.report.acceptance.map((a) => a.id.toUpperCase().replace(/[-_\s]/g, "")));
    const missing = input.acceptanceIds.filter((id) => !reportedIds.has(id.toUpperCase().replace(/[-_\s]/g, "")));
    if (missing.length) mismatches.push({ type: "missing_acceptance_items", detail: missing.join(", ") });
  }

  // Footprint vs prediction.
  const fp = input.expectations.find((e) => e.type === "footprint");
  const t = totals(cumulative);
  const footprint = fp ? footprintVerdict(parseFootprint(fp.statement), { files: t.files, added: t.added }) : null;

  let drift: Drift | null = null;
  if (input.driftSince) {
    try {
      drift = await computeDrift(input.repoRoot, input.driftSince, cumulative.map((s) => s.path));
    } catch {
      drift = null;
    }
  }

  const brief: QaBrief = {
    round: input.round,
    status: input.status,
    report_valid: !!input.report,
    files: files.slice(0, MAX_FILES),
    totals: t,
    round_totals: totals(roundStats),
    footprint_vs_prediction: footprint,
    scope_violations: violations,
    red_flags: redFlags,
    red_flag_counts: counts,
    report_mismatches: mismatches,
    dependencies,
    drift,
    sandbox_denials: input.denials,
    checks_last: null,
  };
  if (files.length > MAX_FILES) brief.files_truncated = files.length - MAX_FILES;
  if (!input.report && input.reportErrors.length) brief.report_errors = input.reportErrors.slice(0, 10);
  return brief;
}

export interface CheckOutcome {
  name: string;
  cmd: string;
  status: "pass" | "fail" | "timeout" | "error";
  baseline: string | null;
}

/** Fold check results into the brief and recompute `claimed_pass_but_fails` (AC-7). */
export function applyChecksToBrief(
  brief: QaBrief,
  round: number,
  results: CheckOutcome[],
  report: WorkerReport | null,
  acceptance: { id: string; verify: string | null }[],
): QaBrief {
  const mismatches = brief.report_mismatches.filter((m) => m.type !== "claimed_pass_but_fails");
  if (report) {
    for (const r of results) {
      if (r.status === "pass") continue;
      const claim = lastRuns(report).find((c) => c.exit_code === 0 && commandsMatch(c.command, r.cmd));
      if (claim) {
        mismatches.push({ type: "claimed_pass_but_fails", check: r.name, detail: `worker reported exit 0 for \`${canonicalCommand(claim.command)}\`; independent run: ${r.status}` });
        continue;
      }
      for (const a of acceptance) {
        if (!a.verify || !commandsMatch(a.verify, r.cmd)) continue;
        const ra = report.acceptance.find((x) => x.id.toUpperCase() === a.id.toUpperCase() && x.met);
        if (ra) mismatches.push({ type: "claimed_pass_but_fails", check: r.name, detail: `worker marked ${a.id} met; its Verify command fails (${r.status})` });
      }
    }
  }
  return {
    ...brief,
    report_mismatches: mismatches,
    checks_last: {
      ran_at: new Date().toISOString(),
      round,
      all_passed: results.every((r) => r.status === "pass"),
      results: results.map((r) => ({ name: r.name, status: r.status, baseline: r.baseline })),
    },
  };
}
